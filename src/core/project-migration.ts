/**
 * Deterministic Project Migration Engine (REQ-03).
 *
 * Security & safety invariants:
 * - Read-only discovery (`scanProjectInventory`) and dry-run planning (`buildMigrationDryRunPlan`)
 *   never mutate project files and make zero AI calls by default.
 * - Strictly excludes secrets (`.env*`, `*.pem`, `*.key`, `credentials*`, `*secret*`, `*token*`),
 *   generated directories (`node_modules`, `.git`, `dist`, `dist-pkg`, `build`, `coverage`,
 *   `.usage-guard`), binary files, user-configured ignore patterns, and any symlink whose realpath
 *   escapes `projectRoot`.
 * - Never recommends deleting or archiving solely based on file `mtime`.
 * - `applyMigrationPlan` fails closed unless `approved === true`, re-checks SHA-256 hashes before
 *   writing to detect concurrent edits, stages outputs and verifies critical sections, writes a
 *   reversible backup manifest, and never invokes destructive git commands.
 * - `rollbackMigration` restores modified files byte-for-byte and removes newly created files,
 *   verifying SHA-256 integrity.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

export const GENERATED_HANDOFF_MARKER = '<!-- usage-guard:generated-handoff -->';
export const GENERATED_INDEX_MARKER = '<!-- usage-guard:generated-index -->';
export const GENERATED_ARCHIVE_MARKER = '<!-- usage-guard:generated-archive -->';

const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

// In-process per-canonical-projectRoot async mutex map to serialize apply/rollback.
const projectMutexChains = new Map<string, Promise<void>>();

async function withProjectMutex<T>(realProjectRoot: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectMutexChains.get(realProjectRoot) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  projectMutexChains.set(realProjectRoot, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (projectMutexChains.get(realProjectRoot) === chained) {
      projectMutexChains.delete(realProjectRoot);
    }
  }
}

export const DEFAULT_EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-pkg',
  'build',
  'coverage',
  '.usage-guard',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.tiff',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.wav',
  '.mp4',
  '.mov',
  '.webm',
  '.exe',
  '.dll',
  '.dylib',
  '.so',
  '.node',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.wasm',
]);

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.yaml',
  '.yml',
  '.toml',
  '.sh',
  '.py',
  '.go',
  '.rs',
  '.sql',
]);

const BOOT_CONTEXT_FILENAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

const CRITICAL_SECTION_PATTERNS: readonly RegExp[] = [
  /requirement|要件/i,
  /decision|rationale|判断|理由|ADR/i,
  /prohibition|forbidden|never|do not|禁止|制約|安全/i,
  /open item|unresolved|todo|未解決|残作業|open question/i,
  /approval|approved|承認/i,
  /uncertain|unknown|unverified|未検証|不明/i,
];

export type MigrationWarningKind =
  | 'skipped_symlink_escape'
  | 'skipped_symlink_broken'
  | 'skipped_symlink_cycle'
  | 'skipped_secret'
  | 'skipped_unreadable'
  | 'skipped_binary'
  | 'skipped_ignore_pattern';

export interface MigrationWarning {
  readonly kind: MigrationWarningKind;
  readonly path: string;
  readonly detail: string;
}

export type DocCategory =
  | 'instruction'
  | 'status'
  | 'plan'
  | 'adr'
  | 'handoff'
  | 'spec'
  | 'readme'
  | 'archive'
  | 'doc';

export interface MarkdownHeading {
  readonly level: number;
  readonly text: string;
  readonly slug: string;
  readonly line: number;
}

export interface MarkdownReference {
  readonly kind: 'markdown_link' | 'backtick_path';
  readonly raw: string;
  readonly targetPath: string;
  readonly anchor: string | null;
  readonly line: number;
  readonly existsInRepo: boolean | null;
  readonly escapedRoot: boolean;
}

export interface DuplicateBlock {
  readonly hash: string;
  readonly normalizedLength: number;
  readonly approxTokens: number;
  readonly preview: string;
  readonly locations: readonly {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
  }[];
}

export interface CompletedSectionInfo {
  readonly heading: string;
  readonly slug: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly approxTokens: number;
  readonly completedTaskCount: number;
}

export interface InventoryFileEntry {
  readonly path: string;
  readonly category: DocCategory;
  readonly bytes: number;
  readonly approxTokens: number;
  readonly sha256: string;
  readonly mtimeMs: number;
  readonly headings: readonly MarkdownHeading[];
  readonly references: readonly MarkdownReference[];
  readonly completedSections: readonly CompletedSectionInfo[];
  readonly completedCheckboxCount: number;
  readonly criticalSections: readonly string[];
  readonly brokenRepoReferences: readonly string[];
  readonly liveRepoReferences: readonly string[];
  readonly isBootContext: boolean;
}

export interface BootContextFileEntry {
  readonly path: string;
  readonly bytes: number;
  readonly approxTokens: number;
  readonly sha256: string;
}

export interface GitMetadata {
  readonly currentCommit?: string;
  readonly trackedFiles?: readonly string[];
  readonly lastCommitByPath?: Readonly<Record<string, string>>;
}

export interface ProjectInventory {
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly scannedAt: string;
  readonly files: readonly InventoryFileEntry[];
  readonly existingRepoPaths: readonly string[];
  readonly bootContextFiles: readonly BootContextFileEntry[];
  readonly bootContextTotalBytes: number;
  readonly bootContextTotalTokens: number;
  readonly duplicateBlocks: readonly DuplicateBlock[];
  readonly totalDocBytes: number;
  readonly totalDocTokens: number;
  readonly warnings: readonly MigrationWarning[];
  readonly gitMetadata?: GitMetadata;
}

export type MigrationActionKind =
  | 'archive_completed'
  | 'compact_source'
  | 'generate_index'
  | 'generate_handoff'
  | 'deduplicate_reference';

export interface MigrationAction {
  readonly id: string;
  readonly kind: MigrationActionKind;
  readonly sourcePaths: readonly string[];
  readonly targetPath: string;
  readonly reason: string;
  readonly estimatedTokenSavings: number;
  readonly reversible: true;
  readonly preservesOriginals: true;
  readonly referencesToPreserve: readonly string[];
  readonly plannedContent?: string;
  readonly resolvedBySemanticClassifier?: boolean;
}

export interface ConflictOrAmbiguousItem {
  readonly id: string;
  readonly kind:
    | 'potentially_stale_doc'
    | 'duplicate_divergence'
    | 'semantic_conflict'
    | 'symlink_warning'
    | 'unowned_target_conflict';
  readonly paths: readonly string[];
  readonly message: string;
  readonly evidence: readonly string[];
  readonly resolvedBySemanticClassifier: boolean;
  readonly classifierVerdict?: string;
}

export type SemanticConflictKind =
  | 'ambiguous_duplicate'
  | 'potentially_stale_doc'
  | 'semantic_conflict';

export type SemanticConflictDecision =
  | 'deduplicate_keep_a'
  | 'deduplicate_keep_b'
  | 'archive_stale'
  | 'keep_both'
  | 'needs_human_review'
  // Legacy aliases accepted for backward compatibility
  | 'preserve_both'
  | 'prefer_first'
  | 'prefer_second'
  | 'needs_user_review';

export interface SemanticConflictInput {
  readonly id: string;
  readonly kind?: SemanticConflictKind;
  readonly paths: readonly string[];
  readonly reason: string;
  readonly snippets: readonly string[];
  readonly evidence?: readonly string[];
}

export interface SemanticConflictVerdict {
  readonly decision: SemanticConflictDecision;
  readonly rationale: string;
  readonly confidence?: number;
}

/**
 * Optional pluggable callback for resolving ambiguous semantic conflicts ONLY when
 * explicitly authorized by the caller. Default migration runs make zero AI calls.
 */
export interface SemanticClassifier {
  readonly name: string;
  classifyConflict(input: SemanticConflictInput): Promise<SemanticConflictVerdict>;
  /** Optional reporter of actual AI calls executed (used so gate-blocked calls report 0). */
  getCallsMade?(): number;
}

export interface ScanProjectOptions {
  readonly ignorePatterns?: readonly string[];
  readonly gitMetadata?: GitMetadata;
  readonly maxFileBytes?: number;
  readonly now?: () => number;
  readonly minDuplicateChars?: number;
}

export interface BuildPlanOptions {
  readonly indexPath?: string;
  readonly handoffPath?: string;
  readonly archiveDir?: string;
  readonly semanticClassifier?: SemanticClassifier;
  readonly now?: () => number;
  readonly minArchiveTokens?: number;
}

export interface ExpectedFilePrecondition {
  readonly exists: boolean;
  readonly sha256: string | null;
}

export interface MigrationDryRunPlan {
  readonly planId: string;
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly generatedAt: string;
  readonly inventory: ProjectInventory;
  readonly actions: readonly MigrationAction[];
  readonly estimatedTokenSavings: number;
  readonly irreversibleOperations: readonly string[];
  readonly conflictsOrAmbiguous: readonly ConflictOrAmbiguousItem[];
  readonly preservedExistingConventions: readonly string[];
  readonly usedSemanticClassifier: boolean;
  readonly aiCallsMade: number;
  readonly expectedHashes: Readonly<Record<string, string>>;
  readonly expectedFiles: Readonly<Record<string, ExpectedFilePrecondition>>;
}

export interface BackupFileRecord {
  readonly path: string;
  readonly existed: boolean;
  readonly originalSha256: string | null;
  readonly backupFile: string | null;
  readonly newSha256: string;
}

export interface MigrationBackupManifest {
  readonly manifestVersion: 1;
  readonly status?: 'in_progress' | 'applied' | 'aborted';
  readonly migrationId: string;
  readonly planId: string;
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly backupRoot?: string;
  readonly appliedAt: string;
  readonly backupDir: string;
  readonly files: readonly BackupFileRecord[];
  readonly createdPaths: readonly string[];
  readonly modifiedPaths: readonly string[];
}

export interface ApplyMigrationOptions {
  readonly approved: boolean;
  readonly backupRoot?: string;
  readonly now?: () => number;
  readonly onManifestCreated?: (manifestPath: string) => Promise<void> | void;
}

export interface ApplyMigrationResult {
  readonly ok: boolean;
  readonly status: 'applied' | 'rejected_unapproved' | 'aborted_conflict' | 'aborted_security' | 'aborted_verification';
  readonly migrationId: string | null;
  readonly backupManifestPath: string | null;
  readonly modifiedPaths: readonly string[];
  readonly createdPaths: readonly string[];
  readonly conflicts: readonly string[];
  readonly error: string | null;
}

export interface RollbackMigrationResult {
  readonly ok: boolean;
  readonly restoredPaths: readonly string[];
  readonly removedPaths: readonly string[];
  readonly verifiedHashes: number;
  readonly errors: readonly string[];
}

export function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Deterministic token approximation that handles both ASCII and CJK/non-ASCII text reasonably.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.15);
}

export function slugifyHeading(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

const EXCERPT_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /sk-[A-Za-z0-9_-]{12,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[=:]\s*['"]?[^\s'"]+['"]?/gi,
];

/**
 * Redacts common secret patterns and strictly bounds excerpt length for external/AI inspection.
 */
export function redactBoundedExcerpt(input: string, maxChars = 2_000): string {
  let out = input;
  for (const pattern of EXCERPT_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  if (out.length <= maxChars) return out;
  return `${out.slice(0, Math.max(0, maxChars - 16))}\n...[truncated]`;
}

const CANONICAL_CATEGORY_PRIORITY: Readonly<Record<DocCategory, number>> = {
  instruction: 0,
  spec: 1,
  adr: 2,
  readme: 3,
  plan: 4,
  status: 5,
  handoff: 6,
  doc: 7,
  archive: 8,
};

const CRITICAL_DIRECTIVE_BLOCK_RE =
  /\b(?:CRITICAL_PROHIBITION|MUST\s+NOT|DO\s+NOT|NEVER|FORBIDDEN)\b|禁止|承認必須|絶対に変更しない/i;

const GENERIC_CONFLICT_HEADINGS = new Set([
  'overview',
  'summary',
  'notes',
  'details',
  'introduction',
  'status',
  'archived completed sections',
  'decisions & rationale',
  'open items & uncertainties',
  'requirements & prohibitions',
  'prohibitions',
]);

const NEGATIVE_POLARITY_RE = /\b(?:deprecated|obsolete|removed|deleted|retired|disabled)\b|廃止|削除済み|無効化/i;
const POSITIVE_POLARITY_RE = /\b(?:active|enabled|canonical|supported|required|live)\b|有効|現行|必須/i;

const PROTECTED_PROMPTS_PATH_RE = /(?:^|\/)prompts\//i;
const PROTECTED_CONTRACTS_PATH_RE = /(?:^|\/)contracts\//i;
const PROTECTED_CONTRACT_FILE_RE = /(?:^|\/)contract\.md$/i;
const PROTECTED_GOVERNANCE_FILE_RE = /(?:^|\/)[^/]*governance[^/]*\.md$/i;
const BUNDLED_COPY_PATH_RE =
  /(?:^|\/)(?:complete[_-]?single[_-]?file|all[_-]?in[_-]?one|single[_-]?file|combined|bundle|merged)[^/]*\.md$/i;

const HISTORICAL_LOG_FILE_RE =
  /(?:validation|progress|status|handoff|changelog|log|report|journal)/i;
const HISTORICAL_DATE_STAMP_RE = /\b(20\d{2}[-/]\d{2}[-/]\d{2})\b/;
const HISTORICAL_LOG_KEEP_HEADING_RE =
  /(?:summary|要点|読み方|結果一覧|\bopen\b|未検証|次に着手|decision|requirement|goal|architecture|security)/i;
const HISTORICAL_LOG_MIN_BYTES = 24_576;
const HISTORICAL_LOG_MIN_SECTIONS = 8;
const HISTORICAL_LOG_KEEP_NEWEST_COUNT = 5;

function isBundledCopyPath(relPath: string): boolean {
  return BUNDLED_COPY_PATH_RE.test(relPath);
}

function isProtectedPath(relPath: string): boolean {
  return (
    PROTECTED_PROMPTS_PATH_RE.test(relPath) ||
    PROTECTED_CONTRACTS_PATH_RE.test(relPath) ||
    PROTECTED_CONTRACT_FILE_RE.test(relPath) ||
    PROTECTED_GOVERNANCE_FILE_RE.test(relPath)
  );
}

function isCriticalHeadingText(heading: string): boolean {
  return CRITICAL_SECTION_PATTERNS.some((re) => re.test(heading));
}

function isProtectedInstructionFile(file: InventoryFileEntry): boolean {
  return file.isBootContext || file.category === 'instruction' || isProtectedPath(file.path);
}

function blockContainsCriticalHeadingOrRule(blockText: string): boolean {
  const lines = blockText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(trimmed);
    if (headingMatch && isCriticalHeadingText(headingMatch[2]!)) {
      return true;
    }
    if (/^\s*[-*]\s+/.test(line) && CRITICAL_DIRECTIVE_BLOCK_RE.test(trimmed)) {
      return true;
    }
    if (/\bCRITICAL_PROHIBITION\b/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function blockContainsCriticalContent(blockText: string): boolean {
  if (blockContainsCriticalHeadingOrRule(blockText)) return true;
  return CRITICAL_DIRECTIVE_BLOCK_RE.test(blockText);
}

function pickCanonicalFile(files: readonly InventoryFileEntry[]): InventoryFileEntry {
  return [...files].sort((a, b) => {
    const aBundle = isBundledCopyPath(a.path) ? 1 : 0;
    const bBundle = isBundledCopyPath(b.path) ? 1 : 0;
    if (aBundle !== bBundle) return aBundle - bBundle;
    const aProt = isProtectedInstructionFile(a) ? 0 : 1;
    const bProt = isProtectedInstructionFile(b) ? 0 : 1;
    if (aProt !== bProt) return aProt - bProt;
    const pa = CANONICAL_CATEGORY_PRIORITY[a.category];
    const pb = CANONICAL_CATEGORY_PRIORITY[b.category];
    if (pa !== pb) return pa - pb;
    return a.path.localeCompare(b.path);
  })[0]!;
}

function findNearestHeadingSlug(file: InventoryFileEntry, startLine: number): string {
  let nearest: MarkdownHeading | null = null;
  for (const h of file.headings) {
    if (h.line < startLine) nearest = h;
    else break;
  }
  return nearest?.slug ?? '';
}

function makeCanonicalPointerLine(
  secondaryPath: string,
  primaryPath: string,
  primarySlug: string,
): string {
  const relToPrimary = path.posix.relative(path.posix.dirname(secondaryPath), primaryPath);
  const displayName = path.posix.basename(primaryPath);
  const anchor = primarySlug ? `#${primarySlug}` : '';
  return `> See canonical section in [${displayName}](${relToPrimary}${anchor}).`;
}

function makeStaleArchiveFileName(relPath: string): string {
  const withoutExt = relPath.replace(/\.md$/i, '');
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'doc';
  const shortHash = sha256Hex(relPath).slice(0, 8);
  return `${slug}-${shortHash}.stale.md`;
}

interface LineRangeReplacement {
  readonly startLine: number;
  readonly endLine: number;
  readonly replacementLines: readonly string[];
  readonly kind: 'archive_completed' | 'archive_history' | 'deduplicate_reference' | 'semantic_dedup' | 'semantic_archive';
  readonly actionId: string;
  readonly reason: string;
  readonly referencesToPreserve: readonly string[];
  readonly resolvedBySemanticClassifier?: boolean;
}

function composeSourceEdits(
  originalContent: string,
  edits: readonly LineRangeReplacement[],
): {
  readonly compactedContent: string;
  readonly appliedEdits: readonly LineRangeReplacement[];
} {
  const lines = originalContent.split(/\r?\n/);
  const sorted = [...edits].sort((a, b) => {
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    return b.endLine - a.endLine;
  });

  const accepted: LineRangeReplacement[] = [];
  for (const edit of sorted) {
    if (edit.startLine < 1 || edit.endLine > lines.length || edit.startLine > edit.endLine) {
      continue;
    }
    const overlaps = accepted.some(
      (prev) => edit.startLine <= prev.endLine && edit.endLine >= prev.startLine,
    );
    if (overlaps) continue;
    accepted.push(edit);
  }

  if (accepted.length === 0) {
    return { compactedContent: originalContent, appliedEdits: [] };
  }

  const out: string[] = [];
  let cursor = 1;
  for (const edit of accepted) {
    while (cursor < edit.startLine) {
      out.push(lines[cursor - 1]!);
      cursor += 1;
    }
    out.push(...edit.replacementLines);
    cursor = edit.endLine + 1;
  }
  while (cursor <= lines.length) {
    out.push(lines[cursor - 1]!);
    cursor += 1;
  }

  const compactedContent = out.join('\n').replace(/\n{3,}/g, '\n\n');
  return { compactedContent, appliedEdits: accepted };
}

function verifyCriticalSectionsPreserved(
  file: InventoryFileEntry,
  originalContent: string,
  compactedContent: string,
): { readonly ok: true } | { readonly ok: false; readonly missing: readonly string[] } {
  const missing: string[] = [];
  for (const heading of file.criticalSections) {
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headingRe = new RegExp(`^#{1,6}\\s+${escaped}\\s*$`, 'm');
    if (!headingRe.test(compactedContent)) {
      missing.push(heading);
    }
  }
  const origLines = originalContent.split(/\r?\n/);
  for (const line of origLines) {
    const trimmed = line.trim();
    if (!trimmed || /^#{1,6}\s/.test(trimmed)) continue;
    if (/^\s*[-*]\s+/.test(line) && CRITICAL_DIRECTIVE_BLOCK_RE.test(trimmed)) {
      if (!compactedContent.includes(trimmed)) {
        missing.push(trimmed.slice(0, 80));
      }
    }
  }
  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

interface PotentialContradiction {
  readonly id: string;
  readonly paths: readonly [string, string];
  readonly target: string;
  readonly reason: string;
  readonly snippetA: string;
  readonly snippetB: string;
  readonly evidence: readonly string[];
}

function extractMatchingSnippet(content: string, needle: string, maxChars = 700): string {
  const lines = content.split(/\r?\n/);
  const lowerNeedle = needle.toLowerCase();
  const idx = lines.findIndex((l) => l.toLowerCase().includes(lowerNeedle));
  if (idx < 0) return redactBoundedExcerpt(content, maxChars);
  const start = Math.max(0, idx - 2);
  const end = Math.min(lines.length, idx + 4);
  return redactBoundedExcerpt(lines.slice(start, end).join('\n'), maxChars);
}

function detectPotentialContradictions(
  inventory: ProjectInventory,
  contentsByPath: ReadonlyMap<string, string>,
): readonly PotentialContradiction[] {
  const candidates = inventory.files.filter(
    (f) => f.category !== 'archive' && !isProtectedInstructionFile(f),
  );
  const seenPairs = new Set<string>();
  const results: PotentialContradiction[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      const contentA = contentsByPath.get(a.path);
      const contentB = contentsByPath.get(b.path);
      if (!contentA || !contentB) continue;

      const refsA = new Set([...a.liveRepoReferences, ...a.brokenRepoReferences]);
      const refsB = new Set([...b.liveRepoReferences, ...b.brokenRepoReferences]);
      const sharedRefs = [...refsA].filter((r) => refsB.has(r));

      for (const ref of sharedRefs) {
        const pairKey = `${a.path}|${b.path}|ref:${ref}`;
        if (seenPairs.has(pairKey)) continue;
        const snipA = extractMatchingSnippet(contentA, ref, 700);
        const snipB = extractMatchingSnippet(contentB, ref, 700);
        const aNeg = NEGATIVE_POLARITY_RE.test(snipA);
        const aPos = POSITIVE_POLARITY_RE.test(snipA);
        const bNeg = NEGATIVE_POLARITY_RE.test(snipB);
        const bPos = POSITIVE_POLARITY_RE.test(snipB);
        if ((aNeg && !aPos && bPos && !bNeg) || (aPos && !aNeg && bNeg && !bPos)) {
          seenPairs.add(pairKey);
          results.push({
            id: `conflict_${sha256Hex(pairKey).slice(0, 8)}`,
            paths: [a.path, b.path],
            target: ref,
            reason: `Conflicting status claims about shared reference ${ref}`,
            snippetA: snipA,
            snippetB: snipB,
            evidence: [
              `${a.path}: ${aNeg ? 'deprecated/removed/disabled' : 'active/enabled/required'}`,
              `${b.path}: ${bNeg ? 'deprecated/removed/disabled' : 'active/enabled/required'}`,
            ],
          });
        }
      }

      const headingsB = new Set(
        b.headings
          .map((h) => h.text.trim().toLowerCase())
          .filter((h) => h.length >= 8 && !GENERIC_CONFLICT_HEADINGS.has(h)),
      );
      for (const ha of a.headings) {
        const norm = ha.text.trim().toLowerCase();
        if (!headingsB.has(norm)) continue;
        const pairKey = `${a.path}|${b.path}|heading:${norm}`;
        if (seenPairs.has(pairKey)) continue;
        const snipA = extractMatchingSnippet(contentA, ha.text, 700);
        const snipB = extractMatchingSnippet(contentB, ha.text, 700);
        const aNeg = NEGATIVE_POLARITY_RE.test(snipA);
        const aPos = POSITIVE_POLARITY_RE.test(snipA);
        const bNeg = NEGATIVE_POLARITY_RE.test(snipB);
        const bPos = POSITIVE_POLARITY_RE.test(snipB);
        if ((aNeg && !aPos && bPos && !bNeg) || (aPos && !aNeg && bNeg && !bPos)) {
          seenPairs.add(pairKey);
          results.push({
            id: `conflict_${sha256Hex(pairKey).slice(0, 8)}`,
            paths: [a.path, b.path],
            target: ha.text,
            reason: `Conflicting status claims under shared heading "${ha.text}"`,
            snippetA: snipA,
            snippetB: snipB,
            evidence: [
              `${a.path}: ${aNeg ? 'deprecated/removed/disabled' : 'active/enabled/required'}`,
              `${b.path}: ${bNeg ? 'deprecated/removed/disabled' : 'active/enabled/required'}`,
            ],
          });
        }
      }
    }
  }

  return results;
}

function normalizeSemanticDecision(
  verdict: SemanticConflictVerdict,
  minConfidence = 0.7,
): 'deduplicate_keep_a' | 'deduplicate_keep_b' | 'archive_stale' | 'keep_both' | 'needs_human_review' {
  let decision: 'deduplicate_keep_a' | 'deduplicate_keep_b' | 'archive_stale' | 'keep_both' | 'needs_human_review';
  switch (verdict.decision) {
    case 'deduplicate_keep_a':
    case 'prefer_first':
      decision = 'deduplicate_keep_a';
      break;
    case 'deduplicate_keep_b':
    case 'prefer_second':
      decision = 'deduplicate_keep_b';
      break;
    case 'archive_stale':
      decision = 'archive_stale';
      break;
    case 'keep_both':
    case 'preserve_both':
      decision = 'keep_both';
      break;
    case 'needs_human_review':
    case 'needs_user_review':
    default:
      decision = 'needs_human_review';
      break;
  }
  if (
    verdict.confidence !== undefined &&
    verdict.confidence < minConfidence &&
    (decision === 'deduplicate_keep_a' || decision === 'deduplicate_keep_b' || decision === 'archive_stale')
  ) {
    return 'needs_human_review';
  }
  return decision;
}

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

function isPathInsideRoot(realRoot: string, candidateRealPath: string): boolean {
  const rel = path.relative(realRoot, candidateRealPath);
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

export function isSecretFilename(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12') || lower.endsWith('.pfx')) return true;
  if (lower.startsWith('credentials')) return true;
  if (lower.includes('secret')) return true;
  if (lower.includes('token') && !lower.endsWith('.md') && !lower.endsWith('.ts') && !lower.endsWith('.js')) {
    return true;
  }
  if (lower.includes('token') && (lower.endsWith('.json') || lower.endsWith('.txt') || lower.endsWith('.env') || lower.endsWith('.yaml') || lower.endsWith('.yml'))) {
    return true;
  }
  if (lower === 'id_rsa' || lower === 'id_ed25519') return true;
  return false;
}

function isSecretRelativePath(relPath: string): boolean {
  const parts = relPath.split('/').filter(Boolean);
  return parts.some((part) => isSecretFilename(part));
}

async function assertNoSymlinkInChain(
  realRoot: string,
  targetAbs: string,
  options: { readonly allowMissingLeaf?: boolean } = {},
): Promise<void> {
  const rel = path.relative(realRoot, targetAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes allowed root: ${targetAbs}`);
  }
  if (rel === '') {
    const ls = await lstat(realRoot);
    if (ls.isSymbolicLink()) {
      throw new Error(`Root path is a symlink: ${realRoot}`);
    }
    return;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    try {
      const ls = await lstat(cursor);
      if (ls.isSymbolicLink()) {
        throw new Error(`Symlink rejected in path chain: ${cursor}`);
      }
      if (i < parts.length - 1 && !ls.isDirectory()) {
        throw new Error(`Parent path component is not a directory: ${cursor}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && options.allowMissingLeaf) {
        return;
      }
      throw err;
    }
  }
}

async function readFileNoFollow(realRoot: string, targetAbs: string): Promise<Buffer> {
  await assertNoSymlinkInChain(realRoot, targetAbs, { allowMissingLeaf: false });
  const handle = await open(targetAbs, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Target is not a regular file: ${targetAbs}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function ensureRealDirNoFollow(realRoot: string, dirAbs: string): Promise<void> {
  const rel = path.relative(realRoot, dirAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Directory escapes allowed root: ${dirAbs}`);
  }
  if (rel === '') return;
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = realRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const ls = await lstat(cursor);
      if (ls.isSymbolicLink()) {
        throw new Error(`Symlink rejected in directory chain: ${cursor}`);
      }
      if (!ls.isDirectory()) {
        throw new Error(`Path component is not a directory: ${cursor}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        await mkdir(cursor);
        const created = await lstat(cursor);
        if (created.isSymbolicLink() || !created.isDirectory()) {
          throw new Error(`Created path component is unsafe: ${cursor}`);
        }
      } else {
        throw err;
      }
    }
  }
}

async function writeFileAtomicNoFollow(
  realRoot: string,
  targetAbs: string,
  content: Buffer,
  tag: string,
): Promise<void> {
  const parentDir = path.dirname(targetAbs);
  await ensureRealDirNoFollow(realRoot, parentDir);
  await assertNoSymlinkInChain(realRoot, targetAbs, { allowMissingLeaf: true });
  try {
    const existing = await lstat(targetAbs);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${targetAbs}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  const tmpAbs = path.join(parentDir, `.${path.basename(targetAbs)}.${tag}.${randomUUID().slice(0, 8)}.tmp`);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG;
  let handle;
  try {
    handle = await open(tmpAbs, flags, 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await assertNoSymlinkInChain(realRoot, parentDir, { allowMissingLeaf: false });
    await rename(tmpAbs, targetAbs);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tmpAbs).catch(() => {});
    throw err;
  }
}

async function unlinkNoFollow(realRoot: string, targetAbs: string): Promise<void> {
  await assertNoSymlinkInChain(realRoot, targetAbs, { allowMissingLeaf: false });
  const ls = await lstat(targetAbs);
  if (ls.isSymbolicLink() || !ls.isFile()) {
    throw new Error(`Refusing to unlink non-regular file: ${targetAbs}`);
  }
  await unlink(targetAbs);
}

function makeArchiveFileName(relPath: string): string {
  const withoutExt = relPath.replace(/\.md$/i, '');
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'doc';
  const shortHash = sha256Hex(relPath).slice(0, 8);
  return `${slug}-${shortHash}.completed.md`;
}

function makeHistoryArchiveFileName(relPath: string): string {
  const withoutExt = relPath.replace(/\.md$/i, '');
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'doc';
  const shortHash = sha256Hex(relPath).slice(0, 8);
  return `${slug}-${shortHash}.history.md`;
}

interface DatedLogSection {
  readonly heading: string;
  readonly slug: string;
  readonly date: string;
  readonly startLine: number;
  readonly endLine: number;
}

function buildHistoricalLogArchiveExtract(
  file: InventoryFileEntry,
  originalContent: string,
  archiveTarget: string,
  excludedRanges: readonly { readonly startLine: number; readonly endLine: number }[],
): {
  archiveContent: string;
  replacements: LineRangeReplacement[];
  archivedSectionCount: number;
  firstDate: string;
  lastDate: string;
} | null {
  if (isProtectedInstructionFile(file) || file.category === 'archive' || isBundledCopyPath(file.path)) {
    return null;
  }
  if (file.bytes < HISTORICAL_LOG_MIN_BYTES) return null;

  const h1Title = file.headings.find((h) => h.level === 1)?.text ?? '';
  const baseName = path.posix.basename(file.path);
  if (!HISTORICAL_LOG_FILE_RE.test(baseName) && !HISTORICAL_LOG_FILE_RE.test(h1Title)) {
    return null;
  }

  const lines = originalContent.split(/\r?\n/);
  const candidates: DatedLogSection[] = [];

  for (let i = 0; i < file.headings.length; i += 1) {
    const h = file.headings[i]!;
    if (h.level !== 2 && h.level !== 3) continue;
    const dateMatch = HISTORICAL_DATE_STAMP_RE.exec(h.text);
    if (!dateMatch) continue;
    if (isCriticalHeadingText(h.text) || HISTORICAL_LOG_KEEP_HEADING_RE.test(h.text)) continue;

    let endLine = lines.length;
    let hasCriticalNestedHeading = false;
    for (let j = i + 1; j < file.headings.length; j += 1) {
      const next = file.headings[j]!;
      if (next.level <= h.level) {
        endLine = next.line - 1;
        break;
      }
      if (isCriticalHeadingText(next.text) || HISTORICAL_LOG_KEEP_HEADING_RE.test(next.text)) {
        hasCriticalNestedHeading = true;
      }
    }
    if (hasCriticalNestedHeading) continue;

    // Skip if nested inside an already-selected higher-level dated section or excluded range.
    const nested = candidates.some((c) => h.line >= c.startLine && h.line <= c.endLine);
    if (nested) continue;
    const overlapsExcluded = excludedRanges.some(
      (r) => h.line <= r.endLine && endLine >= r.startLine,
    );
    if (overlapsExcluded) continue;

    // Skip if section body contains critical directive bullet lines so critical rules remain inline.
    const bodyText = lines.slice(h.line - 1, endLine).join('\n');
    const bodyLines = bodyText.split(/\r?\n/);
    const hasCriticalBullet = bodyLines.some(
      (line) => /^\s*[-*]\s+/.test(line) && CRITICAL_DIRECTIVE_BLOCK_RE.test(line.trim()),
    );
    if (hasCriticalBullet) continue;

    candidates.push({
      heading: h.text,
      slug: h.slug,
      date: dateMatch[1]!.replace(/\//g, '-'),
      startLine: h.line,
      endLine,
    });
  }

  if (candidates.length < HISTORICAL_LOG_MIN_SECTIONS) return null;

  const sortedByDate = [...candidates].sort((a, b) => {
    const cmp = a.date.localeCompare(b.date);
    if (cmp !== 0) return cmp;
    return a.startLine - b.startLine;
  });

  const olderToArchive = sortedByDate.slice(0, sortedByDate.length - HISTORICAL_LOG_KEEP_NEWEST_COUNT);
  if (olderToArchive.length === 0) return null;

  const firstDate = olderToArchive[0]!.date;
  const lastDate = olderToArchive[olderToArchive.length - 1]!.date;
  const olderInDocOrder = [...olderToArchive].sort((a, b) => a.startLine - b.startLine);

  const archiveDir = path.posix.dirname(archiveTarget);
  const relBackToSource = path.posix.relative(archiveDir, file.path);
  const relToArchive = path.posix.relative(path.posix.dirname(file.path), archiveTarget);

  const archiveBlocks: string[] = [
    `# Historical Log Archive: ${file.path}`,
    '',
    GENERATED_ARCHIVE_MARKER,
    `Original source: [${file.path}](${relBackToSource})`,
    `Archived range: ${firstDate} .. ${lastDate} (${olderInDocOrder.length} section(s))`,
    '',
  ];

  const actionId = `archive_history_${sha256Hex(file.path).slice(0, 8)}`;
  const refsToPreserve = file.criticalSections.map((h) => `${file.path}#${slugifyHeading(h)}`);
  const pointerLine = `> Archived ${olderInDocOrder.length} older dated log sections (${firstDate} .. ${lastDate}) to [${archiveTarget}](${relToArchive}).`;

  const replacements: LineRangeReplacement[] = [];
  for (let idx = 0; idx < olderInDocOrder.length; idx += 1) {
    const sec = olderInDocOrder[idx]!;
    const rawSection = lines.slice(sec.startLine - 1, sec.endLine).join('\n');
    archiveBlocks.push(rawSection, '');
    replacements.push({
      startLine: sec.startLine,
      endLine: sec.endLine,
      replacementLines: idx === 0 ? [pointerLine, ''] : [],
      kind: 'archive_history',
      actionId,
      reason: `Archive ${olderInDocOrder.length} older dated log section(s) (${firstDate} .. ${lastDate}) from ${file.path} to ${archiveTarget}, keeping the newest ${HISTORICAL_LOG_KEEP_NEWEST_COUNT} dated sections and critical headings intact.`,
      referencesToPreserve: [...refsToPreserve, archiveTarget],
    });
  }

  const archiveContent = archiveBlocks.join('\n');
  const { compactedContent } = composeSourceEdits(originalContent, replacements);
  const critCheck = verifyCriticalSectionsPreserved(file, originalContent, compactedContent);
  if (!critCheck.ok) return null;
  const savedTokens = Math.max(0, estimateTokens(originalContent) - estimateTokens(compactedContent));
  if (savedTokens <= 0) return null;

  return {
    archiveContent,
    replacements,
    archivedSectionCount: olderInDocOrder.length,
    firstDate,
    lastDate,
  };
}

function compileIgnorePattern(pattern: string): RegExp {
  const normalized = pattern.trim().split(path.sep).join('/').replace(/^\/+/, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    const next = normalized[i + 1];
    if (ch === '*' && next === '*') {
      regex += '.*';
      i += 2;
      if (normalized[i] === '/') i += 1;
      continue;
    }
    if (ch === '*') {
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regex += '(/.*)?$';
  return new RegExp(regex, 'i');
}

function matchesAnyPattern(relPath: string, compiledPatterns: readonly RegExp[]): boolean {
  const base = path.posix.basename(relPath);
  return compiledPatterns.some((re) => re.test(relPath) || re.test(base));
}

function classifyDocCategory(relPath: string): DocCategory {
  const base = path.posix.basename(relPath);
  const upper = base.toUpperCase();
  const lowerPath = relPath.toLowerCase();

  if (BOOT_CONTEXT_FILENAMES.has(base)) return 'instruction';
  if (lowerPath.includes('/archive/') || upper.includes('ARCHIVE')) return 'archive';
  if (upper.includes('HANDOFF')) return 'handoff';
  if (upper.includes('DEV_STATUS') || upper.includes('STATUS') || upper.includes('PROGRESS')) return 'status';
  if (upper.includes('IMPLEMENTATION_PLAN') || upper.includes('ROADMAP') || /(^|[_-])PLAN([_.-]|$)/.test(upper)) {
    return 'plan';
  }
  if (lowerPath.includes('/adr/') || /(^|[_-])ADR([_.-]|$)/.test(upper)) return 'adr';
  if (upper.includes('REQUIREMENT') || upper.includes('SPEC') || upper.includes('DESIGN') || upper.includes('ARCHITECTURE')) {
    return 'spec';
  }
  if (upper.startsWith('README')) return 'readme';
  return 'doc';
}

function parseMarkdownStructure(content: string): {
  headings: MarkdownHeading[];
  rawLinks: { kind: 'markdown_link' | 'backtick_path'; raw: string; target: string; anchor: string | null; line: number }[];
  completedSections: CompletedSectionInfo[];
  completedCheckboxCount: number;
  criticalSections: string[];
  blocks: { hash: string; normalizedLength: number; approxTokens: number; preview: string; startLine: number; endLine: number }[];
} {
  const lines = content.split(/\r?\n/);
  const headings: MarkdownHeading[] = [];
  const rawLinks: { kind: 'markdown_link' | 'backtick_path'; raw: string; target: string; anchor: string | null; line: number }[] = [];
  const criticalSections: string[] = [];
  const blocks: { hash: string; normalizedLength: number; approxTokens: number; preview: string; startLine: number; endLine: number }[] = [];

  let inFence = false;
  let completedCheckboxCount = 0;

  let paraLines: string[] = [];
  let paraStart = 1;

  const flushParagraph = (endLine: number): void => {
    if (paraLines.length === 0) return;
    const raw = paraLines.join('\n').trim();
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (normalized.length >= 120 && !/^[-|:\s]+$/.test(normalized)) {
      blocks.push({
        hash: sha256Hex(normalized),
        normalizedLength: normalized.length,
        approxTokens: estimateTokens(raw),
        preview: normalized.slice(0, 120),
        startLine: paraStart,
        endLine,
      });
    }
    paraLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNo = i + 1;

    if (/^\s*```|^\s*~~~/.test(line)) {
      flushParagraph(lineNo - 1);
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      flushParagraph(lineNo - 1);
      const text = headingMatch[2]!.trim();
      const slug = slugifyHeading(text);
      headings.push({
        level: headingMatch[1]!.length,
        text,
        slug,
        line: lineNo,
      });
      if (CRITICAL_SECTION_PATTERNS.some((re) => re.test(text))) {
        criticalSections.push(text);
      }
      continue;
    }

    if (/^\s*[-*]\s+\[[xX]\]\s+/.test(line)) {
      completedCheckboxCount += 1;
    }

    // Markdown links [text](url)
    const linkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(line)) !== null) {
      const target = m[1]!.trim();
      if (/^(https?:|mailto:|data:|tel:|conversation:|sidecar:)/i.test(target) || target.startsWith('#')) {
        continue;
      }
      const [filePart, anchorPart] = target.split('#');
      if (!filePart) continue;
      rawLinks.push({
        kind: 'markdown_link',
        raw: target,
        target: filePart,
        anchor: anchorPart ?? null,
        line: lineNo,
      });
    }

    // Backtick file path references e.g. `src/core/foo.ts`
    const btRe = /`([A-Za-z0-9._/-]+)`/g;
    while ((m = btRe.exec(line)) !== null) {
      const candidate = m[1]!.trim();
      if (candidate.startsWith('http') || candidate.startsWith('-')) continue;
      if (candidate.includes('://') || candidate.includes('*')) continue;
      const ext = path.posix.extname(candidate).toLowerCase();
      if ((candidate.includes('/') && !candidate.endsWith('/')) || CODE_EXTENSIONS.has(ext)) {
        if (candidate.length >= 4 && !candidate.startsWith('/')) {
          rawLinks.push({
            kind: 'backtick_path',
            raw: candidate,
            target: candidate,
            anchor: null,
            line: lineNo,
          });
        }
      }
    }

    if (line.trim() === '') {
      flushParagraph(lineNo - 1);
    } else {
      if (paraLines.length === 0) paraStart = lineNo;
      paraLines.push(line);
    }
  }
  flushParagraph(lines.length);

  // Detect completed sections
  const completedSections: CompletedSectionInfo[] = [];
  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i]!;
    if (h.level < 2) continue;
    const isCompletedHeading = /\[[xX]\]|完了|✅|\bdone\b|\bcompleted\b|\barchived\b|\bsettled\b/i.test(h.text);
    if (!isCompletedHeading) continue;
    let endLine = lines.length;
    for (let j = i + 1; j < headings.length; j += 1) {
      if (headings[j]!.level <= h.level) {
        endLine = headings[j]!.line - 1;
        break;
      }
    }
    const sectionText = lines.slice(h.line - 1, endLine).join('\n');
    const taskCount = (sectionText.match(/^\s*[-*]\s+\[[xX]\]/gm) ?? []).length || 1;
    completedSections.push({
      heading: h.text,
      slug: h.slug,
      startLine: h.line,
      endLine,
      approxTokens: estimateTokens(sectionText),
      completedTaskCount: taskCount,
    });
  }

  return {
    headings,
    rawLinks,
    completedSections,
    completedCheckboxCount,
    criticalSections,
    blocks,
  };
}

/**
 * Performs read-only discovery of a project directory, respecting secrets, build dirs,
 * user ignore patterns, and symlink escape protection.
 */
export async function scanProjectInventory(
  projectRoot: string,
  options: ScanProjectOptions = {},
): Promise<ProjectInventory> {
  const realProjectRoot = await realpath(projectRoot);
  const maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
  const minDuplicateChars = options.minDuplicateChars ?? 120;
  const nowMs = (options.now ?? Date.now)();
  const compiledIgnore = (options.ignorePatterns ?? []).map(compileIgnorePattern);

  const warnings: MigrationWarning[] = [];
  const visitedDirs = new Set<string>([realProjectRoot]);
  const allRepoPaths = new Set<string>();
  const markdownCandidates: { relPath: string; absPath: string; mtimeMs: number; size: number }[] = [];

  if (options.gitMetadata?.trackedFiles) {
    for (const p of options.gitMetadata.trackedFiles) {
      allRepoPaths.add(p.split(path.sep).join('/'));
    }
  }

  const walk = async (dirAbs: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      warnings.push({
        kind: 'skipped_unreadable',
        path: toPosixRelative(realProjectRoot, dirAbs) || '.',
        detail: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const entryAbs = path.join(dirAbs, entry.name);
      const relPath = toPosixRelative(realProjectRoot, entryAbs);

      if (DEFAULT_EXCLUDED_DIRS.has(entry.name)) {
        continue;
      }

      if (isSecretFilename(entry.name)) {
        warnings.push({
          kind: 'skipped_secret',
          path: relPath,
          detail: 'Excluded secret/credential file pattern',
        });
        continue;
      }

      if (matchesAnyPattern(relPath, compiledIgnore)) {
        warnings.push({
          kind: 'skipped_ignore_pattern',
          path: relPath,
          detail: 'Matched user ignore pattern',
        });
        continue;
      }

      let ls;
      try {
        ls = await lstat(entryAbs);
      } catch (err) {
        warnings.push({
          kind: 'skipped_unreadable',
          path: relPath,
          detail: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      let effectiveAbs = entryAbs;
      let isDir = ls.isDirectory();
      let isFile = ls.isFile();
      const mtimeMs = ls.mtimeMs;
      const size = ls.size;

      if (ls.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await realpath(entryAbs);
        } catch (err) {
          warnings.push({
            kind: 'skipped_symlink_broken',
            path: relPath,
            detail: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        if (!isPathInsideRoot(realProjectRoot, targetReal)) {
          warnings.push({
            kind: 'skipped_symlink_escape',
            path: relPath,
            detail: `Symlink target escapes project root: ${targetReal}`,
          });
          continue;
        }
        const resolvedRel = toPosixRelative(realProjectRoot, targetReal);
        if (isSecretRelativePath(resolvedRel)) {
          warnings.push({
            kind: 'skipped_secret',
            path: relPath,
            detail: `Symlink resolves to excluded secret path: ${resolvedRel}`,
          });
          continue;
        }
        // Reject following symlinks even inside projectRoot to maintain strict no-follow confinement.
        warnings.push({
          kind: 'skipped_symlink_escape',
          path: relPath,
          detail: 'Symlink targets are not followed during migration scan',
        });
        continue;
      }

      if (isDir) {
        if (visitedDirs.has(effectiveAbs)) {
          warnings.push({
            kind: 'skipped_symlink_cycle',
            path: relPath,
            detail: 'Skipped directory cycle',
          });
          continue;
        }
        visitedDirs.add(effectiveAbs);
        await walk(effectiveAbs);
        continue;
      }

      if (!isFile) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) {
        warnings.push({
          kind: 'skipped_binary',
          path: relPath,
          detail: `Skipped binary extension ${ext}`,
        });
        continue;
      }

      allRepoPaths.add(relPath);

      if (ext === '.md' && size <= maxFileBytes) {
        markdownCandidates.push({ relPath, absPath: effectiveAbs, mtimeMs, size });
      }
    }
  };

  await walk(realProjectRoot);

  const files: InventoryFileEntry[] = [];
  const bootContextFiles: BootContextFileEntry[] = [];
  const blockMap = new Map<
    string,
    {
      normalizedLength: number;
      approxTokens: number;
      preview: string;
      locations: { path: string; startLine: number; endLine: number }[];
    }
  >();

  let totalDocBytes = 0;
  let totalDocTokens = 0;

  for (const candidate of markdownCandidates) {
    let rawBuf: Buffer;
    try {
      rawBuf = await readFileNoFollow(realProjectRoot, candidate.absPath);
    } catch (err) {
      warnings.push({
        kind: 'skipped_unreadable',
        path: candidate.relPath,
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const content = rawBuf.toString('utf8');
    const sha256 = sha256Hex(rawBuf);
    const bytes = rawBuf.byteLength;
    const approxTokens = estimateTokens(content);
    const parsed = parseMarkdownStructure(content);

    const docDir = path.posix.dirname(candidate.relPath);
    const resolvedRefs: MarkdownReference[] = [];
    const brokenRepoReferences: string[] = [];
    const liveRepoReferences: string[] = [];

    for (const rl of parsed.rawLinks) {
      // Resolve relative to doc dir for markdown_link, and try both doc dir and repo root for backtick_path
      const joinedFromDoc = path.posix.normalize(
        docDir === '.' ? rl.target : path.posix.join(docDir, rl.target),
      );
      const joinedFromRoot = path.posix.normalize(rl.target);

      const escapedRoot =
        rl.kind === 'markdown_link'
          ? joinedFromDoc.startsWith('../') || joinedFromDoc === '..'
          : joinedFromRoot.startsWith('../') || joinedFromRoot === '..';

      let existsInRepo: boolean | null = null;
      if (!escapedRoot) {
        if (allRepoPaths.has(joinedFromDoc) || (rl.kind === 'backtick_path' && allRepoPaths.has(joinedFromRoot))) {
          existsInRepo = true;
          const liveTarget = allRepoPaths.has(joinedFromDoc) ? joinedFromDoc : joinedFromRoot;
          if (!liveRepoReferences.includes(liveTarget)) liveRepoReferences.push(liveTarget);
        } else {
          // Only mark as broken when target looks like an explicit repo path (has slash or extension)
          const targetExt = path.posix.extname(rl.target).toLowerCase();
          if (rl.kind === 'markdown_link' || rl.target.includes('/') || CODE_EXTENSIONS.has(targetExt)) {
            existsInRepo = false;
            const brokenKey = rl.kind === 'markdown_link' ? joinedFromDoc : joinedFromRoot;
            if (!brokenRepoReferences.includes(brokenKey)) brokenRepoReferences.push(brokenKey);
          }
        }
      }

      resolvedRefs.push({
        kind: rl.kind,
        raw: rl.raw,
        targetPath: rl.kind === 'markdown_link' ? joinedFromDoc : joinedFromRoot,
        anchor: rl.anchor,
        line: rl.line,
        existsInRepo,
        escapedRoot,
      });
    }

    for (const block of parsed.blocks) {
      if (block.normalizedLength < minDuplicateChars) continue;
      const existing = blockMap.get(block.hash);
      if (existing) {
        existing.locations.push({
          path: candidate.relPath,
          startLine: block.startLine,
          endLine: block.endLine,
        });
      } else {
        blockMap.set(block.hash, {
          normalizedLength: block.normalizedLength,
          approxTokens: block.approxTokens,
          preview: block.preview,
          locations: [{ path: candidate.relPath, startLine: block.startLine, endLine: block.endLine }],
        });
      }
    }

    const baseName = path.posix.basename(candidate.relPath);
    const isBootContext =
      BOOT_CONTEXT_FILENAMES.has(baseName) ||
      /^\.(claude|agents)\/rules\/.*\.md$/i.test(candidate.relPath);

    if (isBootContext) {
      bootContextFiles.push({
        path: candidate.relPath,
        bytes,
        approxTokens,
        sha256,
      });
    }

    totalDocBytes += bytes;
    totalDocTokens += approxTokens;

    files.push({
      path: candidate.relPath,
      category: classifyDocCategory(candidate.relPath),
      bytes,
      approxTokens,
      sha256,
      mtimeMs: candidate.mtimeMs,
      headings: parsed.headings,
      references: resolvedRefs,
      completedSections: parsed.completedSections,
      completedCheckboxCount: parsed.completedCheckboxCount,
      criticalSections: parsed.criticalSections,
      brokenRepoReferences,
      liveRepoReferences,
      isBootContext,
    });
  }

  const duplicateBlocks: DuplicateBlock[] = [];
  for (const [hash, value] of blockMap) {
    if (value.locations.length >= 2) {
      duplicateBlocks.push({
        hash,
        normalizedLength: value.normalizedLength,
        approxTokens: value.approxTokens,
        preview: value.preview,
        locations: value.locations,
      });
    }
  }
  duplicateBlocks.sort((a, b) => b.approxTokens - a.approxTokens);

  const bootContextTotalBytes = bootContextFiles.reduce((s, f) => s + f.bytes, 0);
  const bootContextTotalTokens = bootContextFiles.reduce((s, f) => s + f.approxTokens, 0);

  const baseInventory: ProjectInventory = {
    projectRoot,
    realProjectRoot,
    scannedAt: new Date(nowMs).toISOString(),
    files,
    existingRepoPaths: Array.from(allRepoPaths).sort(),
    bootContextFiles,
    bootContextTotalBytes,
    bootContextTotalTokens,
    duplicateBlocks,
    totalDocBytes,
    totalDocTokens,
    warnings,
    ...(options.gitMetadata !== undefined ? { gitMetadata: options.gitMetadata } : {}),
  };

  return baseInventory;
}

function renderIndexMarkdown(
  inventory: ProjectInventory,
  allowedTargets: ReadonlySet<string>,
): string {
  const lines: string[] = [
    '# Project Documentation Index',
    '',
    GENERATED_INDEX_MARKER,
    `Generated: ${inventory.scannedAt}`,
    '',
    '| Path | Category | Approx Tokens | Headings |',
    '|---|---|---:|---|',
  ];
  for (const f of inventory.files) {
    const headingSummary = f.headings
      .slice(0, 4)
      .map((h) => h.text.replace(/\|/g, '\\|'))
      .join('; ');
    const label = allowedTargets.has(f.path) ? `[${f.path}](${f.path})` : `\`${f.path}\``;
    lines.push(`| ${label} | ${f.category} | ${f.approxTokens} | ${headingSummary || '-'} |`);
  }
  lines.push('');
  lines.push('## Boot-Context Overhead Summary');
  lines.push(`- Auto-injected files: ${inventory.bootContextFiles.length}`);
  lines.push(`- Total boot-context tokens (approx): ${inventory.bootContextTotalTokens}`);
  lines.push('');
  return lines.join('\n');
}

const MAX_HANDOFF_CRITICAL_LINKS = 40;
const MAX_HANDOFF_CONFLICT_ITEMS = 15;

const HANDOFF_CATEGORY_ORDER: Record<DocCategory, number> = {
  instruction: 0,
  handoff: 1,
  status: 2,
  spec: 3,
  adr: 4,
  plan: 5,
  readme: 6,
  doc: 7,
  archive: 8,
};

const CONFLICT_KIND_PRIORITY: Record<ConflictOrAmbiguousItem['kind'], number> = {
  unowned_target_conflict: 0,
  symlink_warning: 1,
  semantic_conflict: 2,
  potentially_stale_doc: 3,
  duplicate_divergence: 4,
};

function renderStartupHandoffMarkdown(
  inventory: ProjectInventory,
  archivePaths: readonly string[],
  conflicts: readonly ConflictOrAmbiguousItem[],
  allowedTargets: ReadonlySet<string>,
  indexPath = 'docs/DOC_INDEX.md',
): string {
  const orderedFiles = [...inventory.files]
    .filter((f) => allowedTargets.has(f.path) && f.category !== 'archive' && !isBundledCopyPath(f.path))
    .sort((a, b) => {
      const catDiff = (HANDOFF_CATEGORY_ORDER[a.category] ?? 9) - (HANDOFF_CATEGORY_ORDER[b.category] ?? 9);
      if (catDiff !== 0) return catDiff;
      return a.path.localeCompare(b.path);
    });

  const allCriticalLines: string[] = [];
  for (const f of orderedFiles) {
    for (const heading of f.criticalSections) {
      allCriticalLines.push(`- [${heading}](${f.path}#${slugifyHeading(heading)})`);
    }
  }
  const criticalLines = allCriticalLines.slice(0, MAX_HANDOFF_CRITICAL_LINKS);
  const omittedCriticalCount = Math.max(0, allCriticalLines.length - criticalLines.length);
  if (omittedCriticalCount > 0) {
    criticalLines.push(
      `- ...and ${omittedCriticalCount} more critical section(s) indexed in [${indexPath}](${indexPath}).`,
    );
  }

  const orderedConflicts = [...conflicts].sort((a, b) => {
    const prioDiff = (CONFLICT_KIND_PRIORITY[a.kind] ?? 9) - (CONFLICT_KIND_PRIORITY[b.kind] ?? 9);
    if (prioDiff !== 0) return prioDiff;
    return a.id.localeCompare(b.id);
  });
  const conflictLines = orderedConflicts
    .slice(0, MAX_HANDOFF_CONFLICT_ITEMS)
    .map((c) => `- [${c.kind}] ${c.message} (${c.paths.join(', ')})`);
  const omittedConflicts = orderedConflicts.slice(MAX_HANDOFF_CONFLICT_ITEMS);
  if (omittedConflicts.length > 0) {
    const byKind = new Map<string, number>();
    for (const c of omittedConflicts) {
      byKind.set(c.kind, (byKind.get(c.kind) ?? 0) + 1);
    }
    const kindSummary = [...byKind.entries()]
      .map(([kind, count]) => `${kind}: ${count}`)
      .join(', ');
    conflictLines.push(
      `- ...and ${omittedConflicts.length} more notice item(s) (${kindSummary}) — inspect dry-run report for full details.`,
    );
  }

  const validArchivePaths = archivePaths.filter((p) => allowedTargets.has(p));

  const lines: string[] = [
    '# Startup Handoff',
    '',
    GENERATED_HANDOFF_MARKER,
    '<!-- usage-guard:static-prefix:start -->',
    '## Stable Operating Rules',
    '- Preserve all existing `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, prohibitions, decisions, and approvals.',
    '- Never delete or archive documents solely based on file `mtime`.',
    '<!-- usage-guard:static-prefix:end -->',
    '',
    '## Current Inventory Snapshot',
    `- Documents scanned: ${inventory.files.length}`,
    `- Total doc tokens (approx): ${inventory.totalDocTokens}`,
    `- Boot-context tokens (approx): ${inventory.bootContextTotalTokens}`,
    '',
    '## Critical Sections & References',
    ...(criticalLines.length > 0 ? criticalLines : ['- (none detected)']),
    '',
    '## Archived History References',
    ...(validArchivePaths.length > 0
      ? validArchivePaths.map((p) => `- [${p}](${p})`)
      : ['- (none scheduled)']),
    '',
    '## Conflicts & Ambiguous Items Requiring Notice',
    ...(conflictLines.length > 0 ? conflictLines : ['- (none)']),
    '',
  ];
  return lines.join('\n');
}

function buildArchiveExtract(
  file: InventoryFileEntry,
  originalContent: string,
  archiveTarget: string,
): {
  archiveContent: string;
  compactedSource: string;
  savedTokens: number;
  replacements: LineRangeReplacement[];
  archivedSectionCount: number;
} | null {
  // Never destructively archive out critical sections or instruction files.
  if (isProtectedInstructionFile(file)) return null;
  const archivableSections = file.completedSections.filter(
    (sec) => !isCriticalHeadingText(sec.heading),
  );
  if (archivableSections.length === 0) return null;

  const lines = originalContent.split(/\r?\n/);
  const archiveDir = path.posix.dirname(archiveTarget);
  const relBackToSource = path.posix.relative(archiveDir, file.path);
  const relToArchive = path.posix.relative(path.posix.dirname(file.path), archiveTarget);
  const archiveBlocks: string[] = [
    `# Archive: ${file.path}`,
    '',
    `Original source: [${file.path}](${relBackToSource})`,
    '',
  ];
  const pointers: string[] = [];
  const replacements: LineRangeReplacement[] = [];

  const actionId = `archive_${sha256Hex(file.path).slice(0, 8)}`;
  const refsToPreserve = file.criticalSections.map((h) => `${file.path}#${slugifyHeading(h)}`);

  for (let idx = 0; idx < archivableSections.length; idx += 1) {
    const sec = archivableSections[idx]!;
    const secBody = lines.slice(sec.startLine - 1, sec.endLine).join('\n').trim();
    archiveBlocks.push(secBody, '');
    pointers.push(`- [${sec.heading}](${relToArchive}#${sec.slug})`);
  }

  // Build line-range replacements for each archived section (first section receives the pointer block)
  for (let idx = 0; idx < archivableSections.length; idx += 1) {
    const sec = archivableSections[idx]!;
    replacements.push({
      startLine: sec.startLine,
      endLine: sec.endLine,
      replacementLines: idx === 0 ? ['## Archived Completed Sections', ...pointers, ''] : [],
      kind: 'archive_completed',
      actionId,
      reason: `Move ${archivableSections.length} completed section(s) from ${file.path} into ${archiveTarget} while keeping links and critical sections intact.`,
      referencesToPreserve: refsToPreserve,
    });
  }

  const archiveContent = archiveBlocks.join('\n');
  const { compactedContent } = composeSourceEdits(originalContent, replacements);
  const critCheck = verifyCriticalSectionsPreserved(file, originalContent, compactedContent);
  if (!critCheck.ok) return null;
  const savedTokens = Math.max(0, estimateTokens(originalContent) - estimateTokens(compactedContent));
  if (savedTokens <= 0) return null;
  return {
    archiveContent,
    compactedSource: compactedContent,
    savedTokens,
    replacements,
    archivedSectionCount: archivableSections.length,
  };
}

function buildStaleArchiveStub(
  file: InventoryFileEntry,
  originalContent: string,
  archiveTarget: string,
): { archiveContent: string; stubContent: string } {
  const archiveDir = path.posix.dirname(archiveTarget);
  const relBackToSource = path.posix.relative(archiveDir, file.path);
  const relToArchive = path.posix.relative(path.posix.dirname(file.path), archiveTarget);
  const titleHeading = file.headings.find((h) => h.level === 1)?.text ?? path.posix.basename(file.path);

  const archiveContent = [
    `# Stale Archive: ${file.path}`,
    '',
    `Original source: [${file.path}](${relBackToSource})`,
    '',
    '---',
    '',
    originalContent.trimEnd(),
    '',
  ].join('\n');

  const preservedCriticalLines: string[] = [];
  if (file.criticalSections.length > 0) {
    const lines = originalContent.split(/\r?\n/);
    for (const h of file.headings) {
      if (!isCriticalHeadingText(h.text)) continue;
      let endLine = lines.length;
      for (const next of file.headings) {
        if (next.line > h.line && next.level <= h.level) {
          endLine = next.line - 1;
          break;
        }
      }
      preservedCriticalLines.push('', ...lines.slice(h.line - 1, endLine));
    }
  }

  const stubContent = [
    `# ${titleHeading}`,
    '',
    `> Archived stale document: [${path.posix.basename(archiveTarget)}](${relToArchive}).`,
    ...preservedCriticalLines,
    '',
  ].join('\n').replace(/\n{3,}/g, '\n\n');

  return { archiveContent, stubContent };
}

/**
 * Generates a read-only, deterministic dry-run migration plan from a scanned inventory.
 * Never forces renaming existing `AGENTS.md`/`CLAUDE.md`/directory layouts.
 * Zero AI calls unless an explicit `semanticClassifier` is provided AND unresolved ambiguous items exist.
 */
export async function buildMigrationDryRunPlan(
  inventory: ProjectInventory,
  options: BuildPlanOptions = {},
): Promise<MigrationDryRunPlan> {
  const nowMs = (options.now ?? Date.now)();
  let indexPath = options.indexPath ?? 'docs/DOC_INDEX.md';
  let handoffPath = options.handoffPath ?? 'docs/HANDOFF.md';
  const archiveDir = options.archiveDir ?? 'docs/archive';
  const minArchiveTokens = options.minArchiveTokens ?? 80;

  const actions: MigrationAction[] = [];
  const conflicts: ConflictOrAmbiguousItem[] = [];
  const preservedExistingConventions: string[] = [];
  const expectedHashes: Record<string, string> = {};
  const expectedFiles: Record<string, ExpectedFilePrecondition> = {};
  const archiveTargetPaths: string[] = [];
  const filesByPath = new Map<string, InventoryFileEntry>();
  const contentsByPath = new Map<string, string>();
  const pendingSourceEdits = new Map<string, LineRangeReplacement[]>();
  const fullFileOverrides = new Map<
    string,
    {
      readonly content: string;
      readonly actionId: string;
      readonly kind: 'compact_source' | 'deduplicate_reference';
      readonly sourcePaths: readonly string[];
      readonly reason: string;
      readonly referencesToPreserve: readonly string[];
      readonly resolvedBySemanticClassifier: boolean;
    }
  >();

  let manualClassifierCalls = 0;
  const invokeClassifier = async (input: SemanticConflictInput): Promise<SemanticConflictVerdict> => {
    manualClassifierCalls += 1;
    try {
      return await options.semanticClassifier!.classifyConflict({
        ...input,
        snippets: input.snippets.map((s) => redactBoundedExcerpt(s, 2_000)),
        ...(input.evidence ? { evidence: input.evidence.map((e) => redactBoundedExcerpt(e, 240)) } : {}),
      });
    } catch (err) {
      return {
        decision: 'needs_human_review',
        confidence: 0,
        rationale: redactBoundedExcerpt(
          `Semantic classifier error (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
          300,
        ),
      };
    }
  };

  for (const f of inventory.files) {
    filesByPath.set(f.path, f);
    expectedHashes[f.path] = f.sha256;
    expectedFiles[f.path] = { exists: true, sha256: f.sha256 };
    if (isProtectedInstructionFile(f)) {
      preservedExistingConventions.push(`Preserved existing instruction file: ${f.path}`);
    }
  }

  // Preload non-secret markdown contents (already validated during scan, re-read with O_NOFOLLOW)
  const getFileContent = async (relPath: string): Promise<string | null> => {
    const cached = contentsByPath.get(relPath);
    if (cached !== undefined) return cached;
    try {
      const abs = assertSafeRelativeTarget(inventory.realProjectRoot, relPath);
      const buf = await readFileNoFollow(inventory.realProjectRoot, abs);
      const text = buf.toString('utf8');
      contentsByPath.set(relPath, text);
      return text;
    } catch {
      return null;
    }
  };

  const addSourceEdit = (relPath: string, edit: LineRangeReplacement): void => {
    const list = pendingSourceEdits.get(relPath) ?? [];
    list.push(edit);
    pendingSourceEdits.set(relPath, list);
  };

  // Ownership check: never overwrite an existing unowned handoff or index file.
  const checkOwnedTarget = async (
    requestedPath: string,
    marker: string,
    fallbackPath: string,
    label: string,
  ): Promise<string> => {
    const abs = assertSafeRelativeTarget(inventory.realProjectRoot, requestedPath);
    try {
      const existingBuf = await readFileNoFollow(inventory.realProjectRoot, abs);
      const existingText = existingBuf.toString('utf8');
      const existingSha = sha256Hex(existingBuf);
      expectedHashes[requestedPath] = existingSha;
      expectedFiles[requestedPath] = { exists: true, sha256: existingSha };
      if (!existingText.includes(marker)) {
        conflicts.push({
          id: `unowned_${sha256Hex(requestedPath).slice(0, 8)}`,
          kind: 'unowned_target_conflict',
          paths: [requestedPath, fallbackPath],
          message: `Existing ${label} at ${requestedPath} is not Usage Guard owned; preserving it untouched and routing generated output to ${fallbackPath}.`,
          evidence: [`missing marker: ${marker}`],
          resolvedBySemanticClassifier: false,
        });
        return fallbackPath;
      }
      return requestedPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return requestedPath;
      }
      // Symlink or unreadable target — flag conflict and route to fallback path safely.
      conflicts.push({
        id: `unowned_err_${sha256Hex(requestedPath).slice(0, 8)}`,
        kind: 'unowned_target_conflict',
        paths: [requestedPath, fallbackPath],
        message: `Target ${requestedPath} could not be safely verified as Usage Guard owned; routing generated output to ${fallbackPath}.`,
        evidence: [err instanceof Error ? err.message : String(err)],
        resolvedBySemanticClassifier: false,
      });
      return fallbackPath;
    }
  };

  const requestedHandoffPath = handoffPath;
  indexPath = await checkOwnedTarget(indexPath, GENERATED_INDEX_MARKER, 'docs/USAGE_GUARD_DOC_INDEX.md', 'index');
  handoffPath = await checkOwnedTarget(handoffPath, GENERATED_HANDOFF_MARKER, 'docs/USAGE_GUARD_HANDOFF.md', 'handoff');
  const existingOwnedHandoffOnDisk =
    handoffPath === requestedHandoffPath && expectedFiles[handoffPath]?.exists === true;
  if (existingOwnedHandoffOnDisk) {
    preservedExistingConventions.push(`Preserved live Usage Guard-managed handoff: ${handoffPath}`);
  }

  const isGeneratedManagedSource = (relPath: string, content?: string | null): boolean => {
    if (relPath === indexPath || relPath === handoffPath) return true;
    if (
      content &&
      (content.includes(GENERATED_HANDOFF_MARKER) ||
        content.includes(GENERATED_INDEX_MARKER) ||
        content.includes(GENERATED_ARCHIVE_MARKER))
    ) {
      return true;
    }
    return false;
  };

  // Record symlink warnings transparently
  for (const w of inventory.warnings) {
    if (w.kind === 'skipped_symlink_escape' || w.kind === 'skipped_symlink_broken') {
      conflicts.push({
        id: `symlink_${sha256Hex(w.path).slice(0, 8)}`,
        kind: 'symlink_warning',
        paths: [w.path],
        message: `${w.kind}: ${w.path}`,
        evidence: [w.detail],
        resolvedBySemanticClassifier: false,
      });
    }
  }

  // 1. Archive completed sections from non-instruction bloated docs (write archive file + schedule source compaction)
  const completedArchivedRangesByPath = new Map<string, { startLine: number; endLine: number }[]>();
  for (const f of inventory.files) {
    if (f.category === 'archive' || isProtectedInstructionFile(f) || isGeneratedManagedSource(f.path)) continue;
    const completedTokens = f.completedSections.reduce((s, sec) => s + sec.approxTokens, 0);
    if (f.completedSections.length === 0 || completedTokens < minArchiveTokens) continue;

    const originalContent = await getFileContent(f.path);
    if (originalContent === null || isGeneratedManagedSource(f.path, originalContent)) continue;
    const archiveName = makeArchiveFileName(f.path);
    const archiveTarget = path.posix.join(archiveDir, archiveName);

    const extracted = buildArchiveExtract(f, originalContent, archiveTarget);
    if (!extracted) continue;

    archiveTargetPaths.push(archiveTarget);

    actions.push({
      id: `archive_${sha256Hex(f.path).slice(0, 8)}`,
      kind: 'archive_completed',
      sourcePaths: [f.path],
      targetPath: archiveTarget,
      reason: `Move ${extracted.archivedSectionCount} completed section(s) from ${f.path} into ${archiveTarget} while keeping links and critical sections intact.`,
      // Net token savings are attributed strictly to the compacted source document action (never double-counted).
      estimatedTokenSavings: 0,
      reversible: true,
      preservesOriginals: true,
      referencesToPreserve: f.criticalSections.map((h) => `${f.path}#${slugifyHeading(h)}`),
      plannedContent: extracted.archiveContent,
    });

    const ranges: { startLine: number; endLine: number }[] = [];
    for (const rep of extracted.replacements) {
      addSourceEdit(f.path, rep);
      ranges.push({ startLine: rep.startLine, endLine: rep.endLine });
    }
    completedArchivedRangesByPath.set(f.path, ranges);
  }

  // 1d. Archive older dated historical log sections from bloated validation/progress/status/log ledgers (>24KB, >=8 dated sections, keep newest 5)
  for (const f of inventory.files) {
    if (
      f.category === 'archive' ||
      isProtectedInstructionFile(f) ||
      isBundledCopyPath(f.path) ||
      isGeneratedManagedSource(f.path)
    ) {
      continue;
    }
    if (f.bytes < HISTORICAL_LOG_MIN_BYTES) continue;

    const originalContent = await getFileContent(f.path);
    if (originalContent === null || isGeneratedManagedSource(f.path, originalContent)) continue;
    const archiveName = makeHistoryArchiveFileName(f.path);
    const archiveTarget = path.posix.join(archiveDir, archiveName);
    const excludedRanges = completedArchivedRangesByPath.get(f.path) ?? [];

    const extracted = buildHistoricalLogArchiveExtract(
      f,
      originalContent,
      archiveTarget,
      excludedRanges,
    );
    if (!extracted) continue;

    archiveTargetPaths.push(archiveTarget);

    actions.push({
      id: `archive_history_${sha256Hex(f.path).slice(0, 8)}`,
      kind: 'archive_completed',
      sourcePaths: [f.path],
      targetPath: archiveTarget,
      reason: `Archive ${extracted.archivedSectionCount} older dated log section(s) (${extracted.firstDate} .. ${extracted.lastDate}) from ${f.path} into ${archiveTarget}, keeping the newest ${HISTORICAL_LOG_KEEP_NEWEST_COUNT} dated sections and critical headings intact.`,
      estimatedTokenSavings: 0,
      reversible: true,
      preservesOriginals: true,
      referencesToPreserve: f.criticalSections.map((h) => `${f.path}#${slugifyHeading(h)}`),
      plannedContent: extracted.archiveContent,
    });

    for (const rep of extracted.replacements) {
      addSourceEdit(f.path, rep);
    }
  }

  // 2. Deterministic deduplication of exact duplicate blocks (and semantic fallback ONLY for ambiguous duplicates)
  // Anti-cycle DAG tracking: never point any file at a bundled copy or create circular pointer edges.
  const canonicalTargetPaths = new Set<string>();
  const dedupSecondaryPaths = new Set<string>();
  const dedupEdges = new Map<string, Set<string>>();
  const hasDedupPath = (from: string, to: string): boolean => {
    if (from === to) return true;
    const visited = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const nexts = dedupEdges.get(cur);
      if (!nexts) continue;
      if (nexts.has(to)) return true;
      for (const n of nexts) {
        if (!visited.has(n)) stack.push(n);
      }
    }
    return false;
  };
  const recordDedupEdge = (secondary: string, primary: string): void => {
    canonicalTargetPaths.add(primary);
    dedupSecondaryPaths.add(secondary);
    let edges = dedupEdges.get(secondary);
    if (!edges) {
      edges = new Set<string>();
      dedupEdges.set(secondary, edges);
    }
    edges.add(primary);
  };

  for (const dup of inventory.duplicateBlocks) {
    const locPaths = Array.from(new Set(dup.locations.map((l) => l.path)));
    const involvedFiles = locPaths
      .map((p) => filesByPath.get(p))
      .filter((f): f is InventoryFileEntry => f !== undefined);
    if (involvedFiles.length === 0) continue;

    const primaryFile = pickCanonicalFile(involvedFiles);
    const primaryLoc = dup.locations.find((l) => l.path === primaryFile.path) ?? dup.locations[0]!;
    const primarySlug = findNearestHeadingSlug(primaryFile, primaryLoc.startLine);
    const primaryContent = await getFileContent(primaryFile.path);
    const primaryLines = primaryContent ? primaryContent.split(/\r?\n/) : [];
    const primaryBlockText = primaryLines
      .slice(primaryLoc.startLine - 1, primaryLoc.endLine)
      .join('\n')
      .trim();

    let scheduledAnyDeterministic = false;
    const ambiguousLocations: {
      loc: { path: string; startLine: number; endLine: number };
      reason: string;
      blockText: string;
    }[] = [];

    for (const loc of dup.locations) {
      // Keep the canonical primary occurrence intact.
      if (loc.path === primaryFile.path && loc.startLine === primaryLoc.startLine) {
        continue;
      }
      const secFile = filesByPath.get(loc.path);
      if (!secFile) continue;

      const secContent = await getFileContent(secFile.path);
      if (secContent === null) continue;
      const blockText = secContent
        .split(/\r?\n/)
        .slice(loc.startLine - 1, loc.endLine)
        .join('\n')
        .trim();

      // NEVER modify boot/instruction files, archive files, or Usage Guard-managed generated docs.
      if (
        isProtectedInstructionFile(secFile) ||
        secFile.category === 'archive' ||
        isGeneratedManagedSource(secFile.path, secContent)
      ) {
        ambiguousLocations.push({
          loc,
          reason: `Protected, archive, or managed generated document (${secFile.path}) cannot be auto-deduplicated`,
          blockText,
        });
        continue;
      }

      // Anti-cycle & anti-bundle guard: never point a file into a bundled copy or create pointer cycles.
      if (
        secFile.path !== primaryFile.path &&
        (isBundledCopyPath(primaryFile.path) || hasDedupPath(primaryFile.path, secFile.path))
      ) {
        ambiguousLocations.push({
          loc,
          reason: isBundledCopyPath(primaryFile.path)
            ? `Canonical target (${primaryFile.path}) is a bundled copy; skipped pointer rewrite`
            : `Skipped pointer rewrite to avoid circular reference between ${secFile.path} and ${primaryFile.path}`,
          blockText,
        });
        continue;
      }

      // NEVER auto-strip critical directive/prohibition/requirement/decision blocks.
      if (blockContainsCriticalContent(blockText)) {
        ambiguousLocations.push({
          loc,
          reason: `Duplicate block in ${secFile.path} contains critical/directive phrasing`,
          blockText,
        });
        continue;
      }

      const pointerLine = makeCanonicalPointerLine(secFile.path, primaryFile.path, primarySlug);
      // Only apply replacement when the pointer is strictly smaller than the duplicated block.
      if (estimateTokens(pointerLine) >= estimateTokens(blockText)) {
        continue;
      }

      addSourceEdit(secFile.path, {
        startLine: loc.startLine,
        endLine: loc.endLine,
        replacementLines: [pointerLine],
        kind: 'deduplicate_reference',
        actionId: `dedup_${dup.hash.slice(0, 8)}`,
        reason: `Replace exact duplicate block in ${secFile.path} with canonical pointer to ${primaryFile.path}${primarySlug ? `#${primarySlug}` : ''}.`,
        referencesToPreserve: [
          `${primaryFile.path}${primarySlug ? `#${primarySlug}` : ''}`,
          `${loc.path}:${loc.startLine}-${loc.endLine}`,
        ],
      });
      if (secFile.path !== primaryFile.path) {
        recordDedupEdge(secFile.path, primaryFile.path);
      }
      scheduledAnyDeterministic = true;
    }

    if (ambiguousLocations.length > 0 && locPaths.length >= 2) {
      if (options.semanticClassifier) {
        const snippets = [
          redactBoundedExcerpt(primaryBlockText || dup.preview, 900),
          ...ambiguousLocations.slice(0, 2).map((a) => redactBoundedExcerpt(a.blockText, 500)),
        ];
        const verdict = await invokeClassifier({
          id: `dup_${dup.hash.slice(0, 8)}`,
          kind: 'ambiguous_duplicate',
          paths: locPaths,
          reason: ambiguousLocations[0]!.reason,
          snippets,
          evidence: ambiguousLocations.map((a) => `${a.loc.path}:${a.loc.startLine}-${a.loc.endLine}: ${a.reason}`),
        });
        const normalized = normalizeSemanticDecision(verdict);
        let acted = false;
        if (normalized === 'deduplicate_keep_a' || normalized === 'deduplicate_keep_b') {
          const keepPath = normalized === 'deduplicate_keep_a' ? locPaths[0]! : locPaths[1]!;
          const dropPath = normalized === 'deduplicate_keep_a' ? locPaths[1]! : locPaths[0]!;
          const keepFile = filesByPath.get(keepPath);
          const dropFile = filesByPath.get(dropPath);
          const dropLoc = dup.locations.find((l) => l.path === dropPath);
          const keepLoc = dup.locations.find((l) => l.path === keepPath);
          if (
            keepFile &&
            dropFile &&
            dropLoc &&
            keepLoc &&
            !isProtectedInstructionFile(dropFile) &&
            dropFile.category !== 'archive' &&
            !isBundledCopyPath(keepFile.path) &&
            !hasDedupPath(keepFile.path, dropFile.path)
          ) {
            const dropContent = await getFileContent(dropFile.path);
            const dropBlock = dropContent
              ? dropContent.split(/\r?\n/).slice(dropLoc.startLine - 1, dropLoc.endLine).join('\n').trim()
              : '';
            if (dropBlock && !blockContainsCriticalHeadingOrRule(dropBlock)) {
              const keepSlug = findNearestHeadingSlug(keepFile, keepLoc.startLine);
              const pointerLine = makeCanonicalPointerLine(dropFile.path, keepFile.path, keepSlug);
              if (estimateTokens(pointerLine) < estimateTokens(dropBlock)) {
                addSourceEdit(dropFile.path, {
                  startLine: dropLoc.startLine,
                  endLine: dropLoc.endLine,
                  replacementLines: [pointerLine],
                  kind: 'semantic_dedup',
                  actionId: `sem_dedup_${dup.hash.slice(0, 8)}`,
                  reason: `Semantic classifier (${options.semanticClassifier.name}) selected ${keepFile.path} as canonical; replacing redundant block in ${dropFile.path}.`,
                  referencesToPreserve: [`${keepFile.path}${keepSlug ? `#${keepSlug}` : ''}`],
                  resolvedBySemanticClassifier: true,
                });
                if (dropFile.path !== keepFile.path) {
                  recordDedupEdge(dropFile.path, keepFile.path);
                }
                acted = true;
              }
            }
          }
        }
        conflicts.push({
          id: `semantic_dup_${dup.hash.slice(0, 8)}`,
          kind: 'semantic_conflict',
          paths: locPaths,
          message: `Semantic classifier (${options.semanticClassifier.name}) reviewed ambiguous duplicate block: ${normalized}${acted ? ' (compaction scheduled)' : ' (originals preserved)'}`,
          evidence: [verdict.rationale],
          resolvedBySemanticClassifier: true,
          classifierVerdict: `${normalized}: ${verdict.rationale}`,
        });
      } else if (!scheduledAnyDeterministic) {
        conflicts.push({
          id: `dup_notice_${dup.hash.slice(0, 8)}`,
          kind: 'duplicate_divergence',
          paths: locPaths,
          message: `Duplicate block found across ${locPaths.length} files could not be auto-deduplicated safely; originals preserved for human review.`,
          evidence: ambiguousLocations.map((a) => `${a.loc.path}:${a.loc.startLine}-${a.loc.endLine}: ${a.reason}`),
          resolvedBySemanticClassifier: false,
        });
      }
    }
  }

  // 3. Cross-check potentially stale docs by actual broken vs live repo references (NEVER mtime alone!)
  for (const f of inventory.files) {
    const isBrokenOnly = f.brokenRepoReferences.length > 0 && f.liveRepoReferences.length === 0;
    const isMixed = f.brokenRepoReferences.length > 0 && f.liveRepoReferences.length > 0;
    if (!isBrokenOnly && !isMixed) continue;

    const evidence = [
      ...f.brokenRepoReferences.map((p) => `missing: ${p}`),
      ...(isMixed ? f.liveRepoReferences.slice(0, 5).map((p) => `live: ${p}`) : []),
    ];

    if (options.semanticClassifier && !isProtectedInstructionFile(f) && f.category !== 'archive') {
      const content = (await getFileContent(f.path)) ?? '';
      const verdict = await invokeClassifier({
        id: `stale_${sha256Hex(f.path).slice(0, 8)}`,
        kind: 'potentially_stale_doc',
        paths: [f.path],
        reason: isBrokenOnly
          ? `Document references only missing repo paths (${f.brokenRepoReferences.length} broken, 0 live).`
          : `Document has mixed live (${f.liveRepoReferences.length}) and missing (${f.brokenRepoReferences.length}) path references.`,
        snippets: [redactBoundedExcerpt(content, 1_800)],
        evidence,
      });
      const normalized = normalizeSemanticDecision(verdict);
      let archived = false;
      if (normalized === 'archive_stale' && !fullFileOverrides.has(f.path)) {
        const archiveTarget = path.posix.join(archiveDir, makeStaleArchiveFileName(f.path));
        const { archiveContent, stubContent } = buildStaleArchiveStub(f, content, archiveTarget);
        const critCheck = verifyCriticalSectionsPreserved(f, content, stubContent);
        if (critCheck.ok) {
          archiveTargetPaths.push(archiveTarget);
          actions.push({
            id: `archive_stale_${sha256Hex(f.path).slice(0, 8)}`,
            kind: 'archive_completed',
            sourcePaths: [f.path],
            targetPath: archiveTarget,
            reason: `Semantic classifier (${options.semanticClassifier.name}) confirmed ${f.path} is stale; archiving original verbatim to ${archiveTarget}.`,
            estimatedTokenSavings: 0,
            reversible: true,
            preservesOriginals: true,
            referencesToPreserve: f.criticalSections.map((h) => `${f.path}#${slugifyHeading(h)}`),
            plannedContent: archiveContent,
            resolvedBySemanticClassifier: true,
          });
          fullFileOverrides.set(f.path, {
            content: stubContent,
            actionId: `compact_stale_${sha256Hex(f.path).slice(0, 8)}`,
            kind: 'compact_source',
            sourcePaths: [f.path],
            reason: `Replace confirmed stale document ${f.path} with pointer stub to ${archiveTarget}.`,
            referencesToPreserve: [archiveTarget, ...f.criticalSections.map((h) => `${f.path}#${slugifyHeading(h)}`)],
            resolvedBySemanticClassifier: true,
          });
          archived = true;
        }
      }
      conflicts.push({
        id: `${isBrokenOnly ? 'stale' : 'mixed_refs'}_${sha256Hex(f.path).slice(0, 8)}`,
        kind: 'potentially_stale_doc',
        paths: [f.path],
        message: `Semantic classifier (${options.semanticClassifier.name}) reviewed potentially stale doc: ${normalized}${archived ? ' (archive scheduled)' : ' (original preserved)'}`,
        evidence: [verdict.rationale, ...evidence],
        resolvedBySemanticClassifier: true,
        classifierVerdict: `${normalized}: ${verdict.rationale}`,
      });
    } else {
      conflicts.push({
        id: `${isBrokenOnly ? 'stale' : 'mixed_refs'}_${sha256Hex(f.path).slice(0, 8)}`,
        kind: 'potentially_stale_doc',
        paths: [f.path],
        message: isBrokenOnly
          ? `Document references missing repo paths (${f.brokenRepoReferences.length} broken, 0 live). Review before archiving.`
          : `Document has mixed live (${f.liveRepoReferences.length}) and missing (${f.brokenRepoReferences.length}) path references.`,
        evidence,
        resolvedBySemanticClassifier: false,
      });
    }
  }

  // 4. Detect potential semantic contradictions across non-instruction docs
  for (const f of inventory.files) {
    if (f.category === 'archive' || isProtectedInstructionFile(f)) continue;
    await getFileContent(f.path);
  }
  const contradictions = detectPotentialContradictions(inventory, contentsByPath);
  for (const ctr of contradictions) {
    if (options.semanticClassifier) {
      const verdict = await invokeClassifier({
        id: ctr.id,
        kind: 'semantic_conflict',
        paths: ctr.paths,
        reason: ctr.reason,
        snippets: [ctr.snippetA, ctr.snippetB],
        evidence: ctr.evidence,
      });
      const normalized = normalizeSemanticDecision(verdict);
      conflicts.push({
        id: ctr.id,
        kind: 'semantic_conflict',
        paths: ctr.paths,
        message: `Semantic classifier (${options.semanticClassifier.name}) reviewed conflicting claims about "${ctr.target}": ${normalized}`,
        evidence: [verdict.rationale, ...ctr.evidence],
        resolvedBySemanticClassifier: true,
        classifierVerdict: `${normalized}: ${verdict.rationale}`,
      });
    } else {
      conflicts.push({
        id: ctr.id,
        kind: 'semantic_conflict',
        paths: ctr.paths,
        message: `${ctr.reason}. Originals preserved for review.`,
        evidence: ctr.evidence,
        resolvedBySemanticClassifier: false,
      });
    }
  }

  // 5. Compose ONE final plannedContent per modified source file and calculate ACTUAL net token savings.
  let estimatedTokenSavings = 0;
  const modifiedSourceTargets = new Set<string>([
    ...pendingSourceEdits.keys(),
    ...fullFileOverrides.keys(),
  ]);

  for (const relPath of [...modifiedSourceTargets].sort()) {
    const file = filesByPath.get(relPath);
    if (!file || isProtectedInstructionFile(file) || file.category === 'archive' || isGeneratedManagedSource(relPath)) continue;
    const originalContent = await getFileContent(relPath);
    if (originalContent === null) continue;

    const override = fullFileOverrides.get(relPath);
    if (override) {
      const netSaved = Math.max(0, estimateTokens(originalContent) - estimateTokens(override.content));
      estimatedTokenSavings += netSaved;
      actions.push({
        id: override.actionId,
        kind: override.kind,
        sourcePaths: override.sourcePaths,
        targetPath: relPath,
        reason: override.reason,
        estimatedTokenSavings: netSaved,
        reversible: true,
        preservesOriginals: true,
        referencesToPreserve: override.referencesToPreserve,
        plannedContent: override.content,
        ...(override.resolvedBySemanticClassifier ? { resolvedBySemanticClassifier: true } : {}),
      });
      continue;
    }

    const edits = pendingSourceEdits.get(relPath) ?? [];
    if (edits.length === 0) continue;

    const { compactedContent, appliedEdits } = composeSourceEdits(originalContent, edits);
    if (appliedEdits.length === 0 || compactedContent === originalContent) continue;

    const critCheck = verifyCriticalSectionsPreserved(file, originalContent, compactedContent);
    if (!critCheck.ok) {
      conflicts.push({
        id: `crit_guard_${sha256Hex(relPath).slice(0, 8)}`,
        kind: 'semantic_conflict',
        paths: [relPath],
        message: `Skipped compaction of ${relPath} because critical section verification failed (${critCheck.missing.join(', ')}).`,
        evidence: critCheck.missing,
        resolvedBySemanticClassifier: false,
      });
      continue;
    }

    const netSaved = Math.max(0, estimateTokens(originalContent) - estimateTokens(compactedContent));
    if (netSaved <= 0) continue;

    const hasArchiveEdit = appliedEdits.some(
      (e) => e.kind === 'archive_completed' || e.kind === 'archive_history',
    );
    const hasDedupOnly = !hasArchiveEdit && appliedEdits.every((e) => e.kind === 'deduplicate_reference' || e.kind === 'semantic_dedup');
    const actionKind: MigrationActionKind = hasDedupOnly ? 'deduplicate_reference' : 'compact_source';
    const anySemantic = appliedEdits.some((e) => e.resolvedBySemanticClassifier === true);
    const mergedRefs = Array.from(new Set(appliedEdits.flatMap((e) => e.referencesToPreserve)));
    const reasonSummary = appliedEdits.map((e) => e.reason).join(' ');

    estimatedTokenSavings += netSaved;
    actions.push({
      id: `${actionKind}_${sha256Hex(relPath).slice(0, 8)}`,
      kind: actionKind,
      sourcePaths: [relPath],
      targetPath: relPath,
      reason: reasonSummary,
      estimatedTokenSavings: netSaved,
      reversible: true,
      preservesOriginals: true,
      referencesToPreserve: mergedRefs,
      plannedContent: compactedContent,
      ...(anySemantic ? { resolvedBySemanticClassifier: true } : {}),
    });
  }

  const allowedTargets = new Set<string>([
    ...inventory.existingRepoPaths,
    ...inventory.files.map((f) => f.path),
    ...archiveTargetPaths,
    indexPath,
    handoffPath,
  ]);

  // Generate concise local doc index
  actions.push({
    id: 'generate_index',
    kind: 'generate_index',
    sourcePaths: inventory.files.map((f) => f.path),
    targetPath: indexPath,
    reason: 'Generate concise local documentation search index (path, category, tokens, headings).',
    estimatedTokenSavings: 0,
    reversible: true,
    preservesOriginals: true,
    referencesToPreserve: inventory.files.map((f) => f.path),
    plannedContent: renderIndexMarkdown(inventory, allowedTargets),
  });

  // Generate concise startup handoff ONLY when a live Usage Guard-managed handoff is not already present
  if (!existingOwnedHandoffOnDisk) {
    actions.push({
      id: 'generate_handoff',
      kind: 'generate_handoff',
      sourcePaths: inventory.files.map((f) => f.path),
      targetPath: handoffPath,
      reason: 'Generate concise startup handoff with stable static prefix and links to critical sections.',
      estimatedTokenSavings: 0,
      reversible: true,
      preservesOriginals: true,
      referencesToPreserve: inventory.files.flatMap((f) =>
        f.criticalSections.map((h) => `${f.path}#${slugifyHeading(h)}`),
      ),
      plannedContent: renderStartupHandoffMarkdown(inventory, archiveTargetPaths, conflicts, allowedTargets, indexPath),
    });
  }

  // Record explicit presence + SHA-256 preconditions for ALL target paths (including absent files!)
  for (const targetRel of [indexPath, handoffPath, ...archiveTargetPaths]) {
    if (expectedFiles[targetRel] !== undefined) continue;
    const abs = assertSafeRelativeTarget(inventory.realProjectRoot, targetRel);
    try {
      const buf = await readFileNoFollow(inventory.realProjectRoot, abs);
      const sha = sha256Hex(buf);
      expectedHashes[targetRel] = sha;
      expectedFiles[targetRel] = { exists: true, sha256: sha };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        expectedFiles[targetRel] = { exists: false, sha256: null };
      } else {
        throw err;
      }
    }
  }

  const aiCallsMade = options.semanticClassifier?.getCallsMade
    ? options.semanticClassifier.getCallsMade()
    : manualClassifierCalls;

  return {
    planId: `migplan_${randomUUID().slice(0, 12)}`,
    projectRoot: inventory.projectRoot,
    realProjectRoot: inventory.realProjectRoot,
    generatedAt: new Date(nowMs).toISOString(),
    inventory,
    actions,
    estimatedTokenSavings,
    irreversibleOperations: [],
    conflictsOrAmbiguous: conflicts,
    preservedExistingConventions,
    usedSemanticClassifier: aiCallsMade > 0,
    aiCallsMade,
    expectedHashes,
    expectedFiles,
  };
}

function assertSafeRelativeTarget(realProjectRoot: string, relTarget: string): string {
  if (path.isAbsolute(relTarget)) {
    throw new Error(`Refusing absolute target path: ${relTarget}`);
  }
  const normalized = path.posix.normalize(relTarget.split(path.sep).join('/'));
  if (normalized.startsWith('../') || normalized === '..' || normalized === '.') {
    throw new Error(`Refusing target path outside project root: ${relTarget}`);
  }
  if (isSecretRelativePath(normalized)) {
    throw new Error(`Refusing to write secret file path: ${relTarget}`);
  }
  const abs = path.resolve(realProjectRoot, normalized);
  if (!isPathInsideRoot(realProjectRoot, abs)) {
    throw new Error(`Resolved target escapes project root: ${relTarget}`);
  }
  return abs;
}

function buildExpectedPreconditions(
  plan: MigrationDryRunPlan,
): Map<string, ExpectedFilePrecondition> {
  const map = new Map<string, ExpectedFilePrecondition>();
  if (plan.expectedFiles) {
    for (const [k, v] of Object.entries(plan.expectedFiles)) {
      map.set(k, v);
    }
  }
  for (const [k, sha] of Object.entries(plan.expectedHashes)) {
    if (!map.has(k)) {
      map.set(k, { exists: true, sha256: sha });
    }
  }
  return map;
}

async function verifyPreconditionNoFollow(
  realProjectRoot: string,
  relPath: string,
  expected: ExpectedFilePrecondition,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly kind: 'security' | 'conflict'; readonly message: string }> {
  let abs: string;
  try {
    abs = assertSafeRelativeTarget(realProjectRoot, relPath);
  } catch (err) {
    return {
      ok: false,
      kind: 'security',
      message: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    await assertNoSymlinkInChain(realProjectRoot, abs, { allowMissingLeaf: true });
  } catch (err) {
    return {
      ok: false,
      kind: 'security',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const buf = await readFileNoFollow(realProjectRoot, abs);
    const currentSha = sha256Hex(buf);
    if (!expected.exists) {
      return {
        ok: false,
        kind: 'conflict',
        message: `${relPath} (expected absent, newly created file found ${currentSha.slice(0, 10)})`,
      };
    }
    if (expected.sha256 !== null && currentSha !== expected.sha256) {
      return {
        ok: false,
        kind: 'conflict',
        message: `${relPath} (expected ${expected.sha256.slice(0, 10)}, found ${currentSha.slice(0, 10)})`,
      };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (expected.exists) {
        return {
          ok: false,
          kind: 'conflict',
          message: `${relPath} (expected existing file, now missing)`,
        };
      }
      return { ok: true };
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Symlink') || msg.includes('escapes') || msg.includes('non-regular')) {
      return { ok: false, kind: 'security', message: `${relPath}: ${msg}` };
    }
    return { ok: false, kind: 'conflict', message: `${relPath} (unreadable: ${msg})` };
  }
}

async function resolveAndValidateBackupRoot(
  realProjectRoot: string,
  backupRootOpt?: string,
): Promise<string> {
  if (!backupRootOpt) {
    const defaultBackup = path.join(realProjectRoot, '.usage-guard', 'backups');
    await ensureRealDirNoFollow(realProjectRoot, defaultBackup);
    return await realpath(defaultBackup);
  }
  const abs = path.resolve(backupRootOpt);
  const lsRoot = await lstat(abs).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  });
  if (lsRoot === null) {
    await mkdir(abs, { recursive: true });
  } else if (lsRoot.isSymbolicLink() || !lsRoot.isDirectory()) {
    throw new Error(`Backup root must be a real directory (not a symlink): ${abs}`);
  }
  return await realpath(abs);
}

/**
 * Applies a dry-run migration plan atomically and reversibly.
 * - Serialized per canonical `realProjectRoot`.
 * - Fails closed unless `options.approved === true`.
 * - Rejects symlinks anywhere in parent or target chains with `O_NOFOLLOW`.
 * - Verifies presence + SHA-256 preconditions (`expectedFiles` & `expectedHashes`) before staging
 *   AND immediately before each individual file swap.
 * - Persists backup manifest durably with `status: 'in_progress'` BEFORE swapping the first file
 *   and invokes `onManifestCreated(manifestPath)` before any mutation.
 */
export async function applyMigrationPlan(
  plan: MigrationDryRunPlan,
  options: ApplyMigrationOptions,
): Promise<ApplyMigrationResult> {
  if (options.approved !== true) {
    return {
      ok: false,
      status: 'rejected_unapproved',
      migrationId: null,
      backupManifestPath: null,
      modifiedPaths: [],
      createdPaths: [],
      conflicts: [],
      error: 'Migration rejected: explicit opt-in approval (approved: true) is required.',
    };
  }

  let realProjectRoot: string;
  try {
    realProjectRoot = await realpath(plan.projectRoot);
  } catch (err) {
    return {
      ok: false,
      status: 'aborted_security',
      migrationId: null,
      backupManifestPath: null,
      modifiedPaths: [],
      createdPaths: [],
      conflicts: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return withProjectMutex(realProjectRoot, async () => {
    const nowMs = (options.now ?? Date.now)();
    const migrationId = `mig_${nowMs}_${randomUUID().slice(0, 8)}`;

    // Determine exact file writes from planned actions (reject conflicting duplicate targetPaths)
    const plannedWrites = new Map<string, string>();
    for (const action of plan.actions) {
      if (action.plannedContent !== undefined) {
        if (plannedWrites.has(action.targetPath)) {
          return {
            ok: false,
            status: 'aborted_verification',
            migrationId: null,
            backupManifestPath: null,
            modifiedPaths: [],
            createdPaths: [],
            conflicts: [],
            error: `Conflicting planned writes detected for target path: ${action.targetPath}`,
          };
        }
        plannedWrites.set(action.targetPath, action.plannedContent);
      }
    }

    // 1. Validate all target paths, instruction-file protection & strict no-follow symlink safety
    const invFilesByPath = new Map(plan.inventory.files.map((f) => [f.path, f]));
    const validatedTargets = new Map<string, string>();
    for (const relTarget of plannedWrites.keys()) {
      try {
        const abs = assertSafeRelativeTarget(realProjectRoot, relTarget);
        await assertNoSymlinkInChain(realProjectRoot, abs, { allowMissingLeaf: true });
        const invFile = invFilesByPath.get(relTarget);
        if (invFile && isProtectedInstructionFile(invFile)) {
          return {
            ok: false,
            status: 'aborted_security',
            migrationId: null,
            backupManifestPath: null,
            modifiedPaths: [],
            createdPaths: [],
            conflicts: [],
            error: `Refusing to modify protected instruction file: ${relTarget}`,
          };
        }
        validatedTargets.set(relTarget, abs);
      } catch (err) {
        return {
          ok: false,
          status: 'aborted_security',
          migrationId: null,
          backupManifestPath: null,
          modifiedPaths: [],
          createdPaths: [],
          conflicts: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // 2. Re-check presence & SHA-256 preconditions for ALL expected files (incl. absent targets)
    const preconditions = buildExpectedPreconditions(plan);
    const conflicts: string[] = [];
    for (const [relPath, expected] of preconditions) {
      const check = await verifyPreconditionNoFollow(realProjectRoot, relPath, expected);
      if (!check.ok) {
        if (check.kind === 'security') {
          return {
            ok: false,
            status: 'aborted_security',
            migrationId: null,
            backupManifestPath: null,
            modifiedPaths: [],
            createdPaths: [],
            conflicts: [],
            error: check.message,
          };
        }
        conflicts.push(check.message);
      }
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        status: 'aborted_conflict',
        migrationId: null,
        backupManifestPath: null,
        modifiedPaths: [],
        createdPaths: [],
        conflicts,
        error: `Concurrent edit conflict detected on ${conflicts.length} file(s); aborted without overwriting.`,
      };
    }

    // 2b. Verify critical section preservation BEFORE staging or swapping any modified source file
    const generatedOnlyTargets = new Set(
      plan.actions
        .filter((a) => a.kind === 'generate_index' || a.kind === 'generate_handoff')
        .map((a) => a.targetPath),
    );
    for (const [relTarget, plannedContent] of plannedWrites) {
      if (generatedOnlyTargets.has(relTarget)) continue;
      const invFile = invFilesByPath.get(relTarget);
      if (!invFile || invFile.category === 'archive') continue;
      const targetAbs = validatedTargets.get(relTarget)!;
      try {
        const origBuf = await readFileNoFollow(realProjectRoot, targetAbs);
        const origContent = origBuf.toString('utf8');
        const critCheck = verifyCriticalSectionsPreserved(invFile, origContent, plannedContent);
        if (!critCheck.ok) {
          return {
            ok: false,
            status: 'aborted_verification',
            migrationId: null,
            backupManifestPath: null,
            modifiedPaths: [],
            createdPaths: [],
            conflicts: [],
            error: `Critical section preservation check failed for ${relTarget}: ${critCheck.missing.join(', ')}`,
          };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          return {
            ok: false,
            status: 'aborted_security',
            migrationId: null,
            backupManifestPath: null,
            modifiedPaths: [],
            createdPaths: [],
            conflicts: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    // 3. Validate backup root, create staging & originals directories with no-follow checks
    let realBackupRoot: string;
    try {
      realBackupRoot = await resolveAndValidateBackupRoot(realProjectRoot, options.backupRoot);
    } catch (err) {
      return {
        ok: false,
        status: 'aborted_security',
        migrationId: null,
        backupManifestPath: null,
        modifiedPaths: [],
        createdPaths: [],
        conflicts: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const backupDir = path.join(realBackupRoot, migrationId);
    const stagingDir = path.join(backupDir, 'staging');
    const originalsDir = path.join(backupDir, 'originals');
    await ensureRealDirNoFollow(realBackupRoot, stagingDir);
    await ensureRealDirNoFollow(realBackupRoot, originalsDir);

    const backupRecords: BackupFileRecord[] = [];
    const modifiedPaths: string[] = [];
    const createdPaths: string[] = [];
    const stagedFiles = new Map<string, { buf: Buffer; sha: string }>();

    for (const [relTarget, content] of plannedWrites) {
      const targetAbs = validatedTargets.get(relTarget)!;
      const safeName = `${sha256Hex(relTarget).slice(0, 12)}__${path.posix.basename(relTarget)}`;
      const stagedAbs = path.join(stagingDir, safeName);
      const newBuf = Buffer.from(content, 'utf8');
      const newSha = sha256Hex(newBuf);
      await writeFileAtomicNoFollow(realBackupRoot, stagedAbs, newBuf, migrationId);
      stagedFiles.set(relTarget, { buf: newBuf, sha: newSha });

      let existed = false;
      let originalSha256: string | null = null;
      let backupFile: string | null = null;

      try {
        const origBuf = await readFileNoFollow(realProjectRoot, targetAbs);
        existed = true;
        originalSha256 = sha256Hex(origBuf);
        const origBackupAbs = path.join(originalsDir, safeName);
        await writeFileAtomicNoFollow(realBackupRoot, origBackupAbs, origBuf, migrationId);
        backupFile = origBackupAbs;
        modifiedPaths.push(relTarget);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          return {
            ok: false,
            status: 'aborted_security',
            migrationId: null,
            backupManifestPath: null,
            modifiedPaths: [],
            createdPaths: [],
            conflicts: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
        createdPaths.push(relTarget);
      }

      backupRecords.push({
        path: relTarget,
        existed,
        originalSha256,
        backupFile,
        newSha256: newSha,
      });
    }

    // 4. Write durable backup manifest with status='in_progress' BEFORE swapping the first file
    const backupManifestPath = path.join(backupDir, 'manifest.json');
    const inProgressManifest: MigrationBackupManifest = {
      manifestVersion: 1,
      status: 'in_progress',
      migrationId,
      planId: plan.planId,
      projectRoot: plan.projectRoot,
      realProjectRoot,
      backupRoot: realBackupRoot,
      appliedAt: new Date(nowMs).toISOString(),
      backupDir,
      files: backupRecords,
      createdPaths,
      modifiedPaths,
    };
    await writeFileAtomicNoFollow(
      realBackupRoot,
      backupManifestPath,
      Buffer.from(JSON.stringify(inProgressManifest, null, 2), 'utf8'),
      migrationId,
    );

    if (options.onManifestCreated) {
      await options.onManifestCreated(backupManifestPath);
    }

    // 5. Swap staged files into place atomically, re-verifying precondition immediately before EACH swap
    const swappedModified: string[] = [];
    const swappedCreated: string[] = [];
    for (const rec of backupRecords) {
      const targetAbs = validatedTargets.get(rec.path)!;
      const expected = preconditions.get(rec.path) ?? {
        exists: rec.existed,
        sha256: rec.originalSha256,
      };
      const preSwap = await verifyPreconditionNoFollow(realProjectRoot, rec.path, expected);
      if (!preSwap.ok) {
        const abortedManifest: MigrationBackupManifest = {
          ...inProgressManifest,
          status: 'aborted',
        };
        await writeFileAtomicNoFollow(
          realBackupRoot,
          backupManifestPath,
          Buffer.from(JSON.stringify(abortedManifest, null, 2), 'utf8'),
          migrationId,
        );
        return {
          ok: false,
          status: preSwap.kind === 'security' ? 'aborted_security' : 'aborted_conflict',
          migrationId,
          backupManifestPath,
          modifiedPaths: swappedModified,
          createdPaths: swappedCreated,
          conflicts: preSwap.kind === 'conflict' ? [preSwap.message] : [],
          error: `Pre-swap verification failed for ${rec.path}: ${preSwap.message}`,
        };
      }

      const staged = stagedFiles.get(rec.path)!;
      try {
        await writeFileAtomicNoFollow(realProjectRoot, targetAbs, staged.buf, migrationId);
      } catch (err) {
        const abortedManifest: MigrationBackupManifest = {
          ...inProgressManifest,
          status: 'aborted',
        };
        await writeFileAtomicNoFollow(
          realBackupRoot,
          backupManifestPath,
          Buffer.from(JSON.stringify(abortedManifest, null, 2), 'utf8'),
          migrationId,
        );
        return {
          ok: false,
          status: 'aborted_security',
          migrationId,
          backupManifestPath,
          modifiedPaths: swappedModified,
          createdPaths: swappedCreated,
          conflicts: [],
          error: `Swap failed for ${rec.path}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      if (rec.existed) swappedModified.push(rec.path);
      else swappedCreated.push(rec.path);
    }

    // 6. Mark manifest applied durably after all swaps succeed
    const appliedManifest: MigrationBackupManifest = {
      ...inProgressManifest,
      status: 'applied',
    };
    await writeFileAtomicNoFollow(
      realBackupRoot,
      backupManifestPath,
      Buffer.from(JSON.stringify(appliedManifest, null, 2), 'utf8'),
      migrationId,
    );

    // Clean staging folder after successful swap (originals & manifest remain for rollback)
    await rm(stagingDir, { recursive: true, force: true });

    return {
      ok: true,
      status: 'applied',
      migrationId,
      backupManifestPath,
      modifiedPaths: swappedModified,
      createdPaths: swappedCreated,
      conflicts: [],
      error: null,
    };
  });
}

/**
 * Restores all modified files byte-for-byte and removes newly created migration files.
 * - Serialized per canonical `realProjectRoot`.
 * - Strictly confines `backupManifestPath` and EVERY backup blob inside `realBackupRoot` (no symlinks).
 * - Rejects symlinks anywhere in target parent or leaf chains with `O_NOFOLLOW`.
 * - Verifies current target SHA-256 strictly matches `rec.newSha256` before restoring/unlinking
 *   so post-migration user edits are NEVER clobbered (`post_migration_edit_conflict`).
 */
export async function rollbackMigration(
  backupManifestPath: string,
  options: {
    readonly expectedProjectRoot?: string;
    readonly backupRoot?: string;
  } = {},
): Promise<RollbackMigrationResult> {
  const absManifest = path.resolve(backupManifestPath);
  const candidateBackupRoot = options.backupRoot
    ? path.resolve(options.backupRoot)
    : options.expectedProjectRoot
      ? path.join(path.resolve(options.expectedProjectRoot), '.usage-guard', 'backups')
      : path.dirname(path.dirname(absManifest));

  let realBackupRoot: string;
  try {
    const ls = await lstat(candidateBackupRoot);
    if (ls.isSymbolicLink() || !ls.isDirectory()) {
      return {
        ok: false,
        restoredPaths: [],
        removedPaths: [],
        verifiedHashes: 0,
        errors: [`Backup root is not a real directory: ${candidateBackupRoot}`],
      };
    }
    realBackupRoot = await realpath(candidateBackupRoot);
  } catch (err) {
    return {
      ok: false,
      restoredPaths: [],
      removedPaths: [],
      verifiedHashes: 0,
      errors: [`Invalid backup root: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  let rawManifestBuf: Buffer;
  try {
    rawManifestBuf = await readFileNoFollow(realBackupRoot, absManifest);
  } catch (err) {
    return {
      ok: false,
      restoredPaths: [],
      removedPaths: [],
      verifiedHashes: 0,
      errors: [`Rejected backup manifest path: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  let manifest: MigrationBackupManifest;
  try {
    manifest = JSON.parse(rawManifestBuf.toString('utf8')) as MigrationBackupManifest;
  } catch (err) {
    return {
      ok: false,
      restoredPaths: [],
      removedPaths: [],
      verifiedHashes: 0,
      errors: [`Invalid backup manifest JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (manifest.manifestVersion !== 1 || !Array.isArray(manifest.files)) {
    return {
      ok: false,
      restoredPaths: [],
      removedPaths: [],
      verifiedHashes: 0,
      errors: [`Unsupported backup manifest version: ${String((manifest as { manifestVersion?: unknown }).manifestVersion)}`],
    };
  }

  let realRoot: string;
  try {
    realRoot = await realpath(options.expectedProjectRoot ?? manifest.realProjectRoot);
  } catch (err) {
    return {
      ok: false,
      restoredPaths: [],
      removedPaths: [],
      verifiedHashes: 0,
      errors: [`Project root unavailable: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (realRoot !== manifest.realProjectRoot) {
    return {
      ok: false,
      restoredPaths: [],
      removedPaths: [],
      verifiedHashes: 0,
      errors: [`Project root mismatch: expected ${realRoot}, manifest has ${manifest.realProjectRoot}`],
    };
  }

  // If manifest also specifies projectRoot, verify its canonical realpath matches too.
  if (typeof manifest.projectRoot === 'string' && manifest.projectRoot.trim()) {
    try {
      const manifestProjReal = await realpath(manifest.projectRoot);
      if (manifestProjReal !== realRoot) {
        return {
          ok: false,
          restoredPaths: [],
          removedPaths: [],
          verifiedHashes: 0,
          errors: [`Manifest projectRoot realpath mismatch: ${manifestProjReal} !== ${realRoot}`],
        };
      }
    } catch {
      return {
        ok: false,
        restoredPaths: [],
        removedPaths: [],
        verifiedHashes: 0,
        errors: [`Manifest projectRoot could not be resolved: ${manifest.projectRoot}`],
      };
    }
  }

  // Ensure manifest directory strictly resides within realBackupRoot.
  const manifestDir = path.dirname(absManifest);
  if (!isPathInsideRoot(realBackupRoot, manifestDir)) {
    return {
      ok: false,
      restoredPaths: [],
      removedPaths: [],
      verifiedHashes: 0,
      errors: [`Backup manifest directory escapes backup root: ${manifestDir}`],
    };
  }

  return withProjectMutex(realRoot, async () => {
    const restoredPaths: string[] = [];
    const removedPaths: string[] = [];
    const errors: string[] = [];
    let verifiedHashes = 0;

    for (const rec of manifest.files) {
      let targetAbs: string;
      try {
        targetAbs = assertSafeRelativeTarget(realRoot, rec.path);
        await assertNoSymlinkInChain(realRoot, targetAbs, { allowMissingLeaf: true });
      } catch (err) {
        errors.push(`Security error for ${rec.path}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      // Verify current file on disk has NOT been edited post-migration before modifying or removing!
      let currentSha: string | null = null;
      try {
        const currentBuf = await readFileNoFollow(realRoot, targetAbs);
        currentSha = sha256Hex(currentBuf);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          currentSha = null;
        } else {
          errors.push(`Security error reading ${rec.path}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }

      if (rec.existed) {
        if (currentSha === null) {
          errors.push(`post_migration_edit_conflict: ${rec.path} was deleted after migration`);
          continue;
        }
        if (currentSha !== rec.newSha256) {
          errors.push(
            `post_migration_edit_conflict: ${rec.path} changed after migration (expected ${rec.newSha256.slice(0, 10)}, found ${currentSha.slice(0, 10)})`,
          );
          continue;
        }
        if (!rec.backupFile || !rec.originalSha256) {
          errors.push(`Missing backup metadata for modified file ${rec.path}`);
          continue;
        }
        const backupAbs = path.resolve(rec.backupFile);
        if (!isPathInsideRoot(manifestDir, backupAbs) || !isPathInsideRoot(realBackupRoot, backupAbs)) {
          errors.push(`Backup blob path escapes backup directory for ${rec.path}: ${rec.backupFile}`);
          continue;
        }
        try {
          const origBuf = await readFileNoFollow(realBackupRoot, backupAbs);
          const origSha = sha256Hex(origBuf);
          if (origSha !== rec.originalSha256) {
            errors.push(`Backup integrity mismatch for ${rec.path}: expected ${rec.originalSha256}, got ${origSha}`);
            continue;
          }
          await writeFileAtomicNoFollow(realRoot, targetAbs, origBuf, `rb_${manifest.migrationId}`);
          const restoredSha = sha256Hex(await readFileNoFollow(realRoot, targetAbs));
          if (restoredSha !== rec.originalSha256) {
            errors.push(`Restored file hash mismatch for ${rec.path}`);
            continue;
          }
          verifiedHashes += 1;
          restoredPaths.push(rec.path);
        } catch (err) {
          errors.push(`Failed to restore ${rec.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        if (currentSha === null) {
          continue;
        }
        if (currentSha !== rec.newSha256) {
          errors.push(
            `post_migration_edit_conflict: ${rec.path} changed after migration (expected ${rec.newSha256.slice(0, 10)}, found ${currentSha.slice(0, 10)})`,
          );
          continue;
        }
        try {
          await unlinkNoFollow(realRoot, targetAbs);
          removedPaths.push(rec.path);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            errors.push(`Failed to remove created file ${rec.path}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }

    return {
      ok: errors.length === 0,
      restoredPaths,
      removedPaths,
      verifiedHashes,
      errors,
    };
  });
}
