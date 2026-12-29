import { posix } from 'node:path';

/**
 * Canonicalize a repository-relative POSIX path.
 * Returns null if the path is empty, contains null bytes, is absolute
 * (leading `/` or Windows drive prefix), or escapes the repository root (`..`).
 */
export function normalizeRepoPath(raw: string): string | null {
  if (!raw || raw.includes('\0')) return null;
  const slashed = raw.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null;
  const normalized = posix.normalize(slashed);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null;
  }
  return normalized.replace(/^\.\//, '');
}

function normalizeGlobPattern(raw: string): string | null {
  if (!raw || raw.includes('\0')) return null;
  const slashed = raw.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null;
  const normalized = posix.normalize(slashed);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null;
  }
  return normalized.replace(/^\.\//, '');
}

/**
 * Convert a normalized glob pattern into a linear-time RegExp without ReDoS.
 */
function globToRegExp(pattern: string): RegExp {
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      // Collapse consecutive stars to prevent catastrophic backtracking
      let starCount = 0;
      while (i < pattern.length && pattern[i] === '*') {
        starCount++;
        i++;
      }
      if (starCount >= 2) {
        if (pattern[i] === '/') {
          // `**/` matches zero or more directory segments
          re += '(?:.*/)?';
          i++;
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += '\\' + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += '$';
  return new RegExp(re);
}

/**
 * Simple glob matching for file scope validation with canonical POSIX path normalization.
 * Supports: * (any segment), ** (any depth), ? (single char).
 * Rejects absolute paths and root-escaping traversal paths.
 * Does NOT use external dependencies — keeps CLI lean.
 */
export function minimatch(file: string, pattern: string): boolean {
  const f = normalizeRepoPath(file);
  const p = normalizeGlobPattern(pattern);
  if (f === null || p === null) return false;

  // Exact match
  if (f === p) return true;

  // Universal match (still rejects root-escaping/absolute files above)
  if (p === '**') return true;

  // Pattern ends with /* — matches any file directly in that directory
  if (p.endsWith('/*')) {
    const dir = p.slice(0, -2);
    return f.startsWith(dir + '/') && !f.slice(dir.length + 1).includes('/');
  }

  // Pattern ends with /** — matches any file at any depth under that directory
  if (p.endsWith('/**')) {
    const dir = p.slice(0, -3);
    return f.startsWith(dir + '/');
  }

  return globToRegExp(p).test(f);
}
