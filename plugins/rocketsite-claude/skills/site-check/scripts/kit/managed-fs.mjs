import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

export function safeRelativePath(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") || isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("~")) {
    throw new Error(`${label} must be a project-relative path`);
  }
  const normalized = value.replaceAll("\\", "/");
  if (normalized.split("/").includes("..")) throw new Error(`${label} must stay inside the project`);
  return normalized;
}

function lstat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Whether a file mode carries the POSIX executable bit — and whether that question can be asked here
 * at all.
 *
 * On Windows it cannot. NTFS records no execute permission, so `chmodSync(path, 0o755)` leaves the
 * mode at 0o666, `statSync` reports that back, and Git for Windows runs hooks through its bundled
 * `sh` regardless (`core.filemode` is false in such a checkout). Every caller here uses the bit to
 * decide whether to REJECT a file or SKIP it, and on a platform that cannot record the bit both are
 * wrong: `check` failed every correctly installed hook while naming a repair that does not exist —
 * nothing the kit or the operator can write changes the answer — and the port audit quietly stopped
 * reading any extensionless script. So the answer there is "yes, as far as this filesystem knows",
 * and the caller falls through to whatever it was really testing: the hook's content, the shebang.
 */
export function isExecutableMode(mode) {
  if (process.platform === "win32") return true;
  return (mode & 0o111) !== 0;
}

export function assertManagedPathSafe(root, relativePath, { allowLeafSymlink = false } = {}) {
  const normalized = safeRelativePath(relativePath, relativePath);
  const resolvedRoot = resolve(root);
  const path = resolve(resolvedRoot, normalized);
  const fromRoot = relative(resolvedRoot, path);
  if (fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
    throw new Error(`${relativePath} escapes project root`);
  }
  const parts = normalized.split("/").filter(Boolean);
  let current = resolvedRoot;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    const stat = lstat(current);
    if (!stat) continue;
    const leaf = index === parts.length - 1;
    if (stat.isSymbolicLink() && (!leaf || !allowLeafSymlink)) {
      throw new Error(`${relativePath} uses managed ${leaf ? "artifact" : "parent"} symlink ${relative(resolvedRoot, current)}`);
    }
    if (!leaf && !stat.isDirectory()) throw new Error(`${relativePath} has non-directory parent ${relative(resolvedRoot, current)}`);
  }
  return path;
}

export function ensureManagedParent(root, relativePath, { allowLeafSymlink = false } = {}) {
  const normalized = safeRelativePath(relativePath, relativePath);
  const parts = normalized.split("/").filter(Boolean).slice(0, -1);
  let current = resolve(root);
  for (const part of parts) {
    current = join(current, part);
    const stat = lstat(current);
    if (!stat) mkdirSync(current);
    const created = lstat(current);
    if (!created?.isDirectory() || created.isSymbolicLink()) throw new Error(`${relativePath} has unsafe parent ${relative(resolve(root), current)}`);
  }
  return assertManagedPathSafe(root, relativePath, { allowLeafSymlink });
}

export function writeManagedTextAtomic(root, relativePath, content, mode) {
  const path = ensureManagedParent(root, relativePath);
  const temporaryRelative = `${relativePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  const temporaryPath = ensureManagedParent(root, temporaryRelative);
  try {
    writeFileSync(temporaryPath, content, { encoding: "utf8", flag: "wx", mode });
    if (mode !== undefined) chmodSync(temporaryPath, mode);
    assertManagedPathSafe(root, relativePath);
    assertManagedPathSafe(root, temporaryRelative);
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw new Error(`cannot atomically write ${relativePath}: ${describe(error)}`, { cause: error });
  }
}

export function captureManagedEntry(root, relativePath, backupPath) {
  const path = assertManagedPathSafe(root, relativePath, { allowLeafSymlink: true });
  const stat = lstat(path);
  const record = { targetRoot: resolve(root), relativePath, kind: "missing" };
  if (!stat) return record;
  if (stat.isSymbolicLink()) return { ...record, kind: "symlink", linkTarget: readlinkSync(path) };
  if (!stat.isFile()) throw new Error(`${relativePath} is neither file nor symlink`);
  mkdirSync(dirname(backupPath), { recursive: true });
  copyFileSync(path, backupPath);
  // Record the permission bits so a rollback restores them. Without this the restored file gets the
  // umask default (644), and a rolled-back .agentkit/hooks/* comes back non-executable — git then
  // ignores the hook silently while `check` still passes on content, so the gate stops running unseen.
  return { ...record, kind: "file", backup: backupPath, mode: stat.mode & 0o777 };
}

/**
 * Records for an entry that may be a directory of files — a copied skill. A directory is captured file
 * by file (plus `extraFiles` that do not exist yet, so a rollback removes what the sync adds) and a
 * trailing `directory` record, which a reverse-order restore replays FIRST: the path may have turned
 * into a symlink meanwhile, and the files cannot come back into a symlinked parent.
 */
export function captureManagedTree(root, relativePath, nextBackupPath, extraFiles = []) {
  const path = assertManagedPathSafe(root, relativePath, { allowLeafSymlink: true });
  const stat = lstat(path);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return [captureManagedEntry(root, relativePath, nextBackupPath())];
  const files = new Set([...walkFiles(path), ...extraFiles]);
  const records = [...files].toSorted().map((file) => captureManagedEntry(root, `${relativePath}/${file}`, nextBackupPath()));
  records.push({ targetRoot: resolve(root), relativePath, kind: "directory" });
  return records;
}

function walkFiles(directory, prefix = "") {
  const files = [];
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const child = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walkFiles(directory, child));
    else files.push(child);
  }
  return files;
}

export function writeManagedSymlinkAtomic(root, relativePath, target) {
  const path = ensureManagedParent(root, relativePath, { allowLeafSymlink: true });
  const stat = lstat(path);
  if (stat?.isDirectory() && !stat.isSymbolicLink()) throw new Error(`${relativePath} is a directory`);
  const temporaryRelative = `${relativePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  const temporaryPath = ensureManagedParent(root, temporaryRelative);
  try {
    symlinkSync(target, temporaryPath);
    assertManagedPathSafe(root, relativePath, { allowLeafSymlink: true });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw new Error(`cannot atomically write symlink ${relativePath}: ${describe(error)}`, { cause: error });
  }
}

const SYMLINK_UNSUPPORTED = new Set(["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "UNKNOWN"]);

/**
 * Whether this checkout can carry a symlink at all. Windows without Developer Mode, some network and
 * container filesystems, and archive-extracted trees all refuse `symlink(2)` — and a checkout where
 * the refusal is silently swallowed leaves a stale copied model entrypoint nobody notices.
 * Probing once per project is what lets the kit choose copy delivery deliberately instead of
 * discovering the limitation as a crash mid-sync.
 */
export function supportsManagedSymlink(root) {
  const relativePath = `.agent-kit-symlink-probe-${process.pid}-${randomBytes(8).toString("hex")}`;
  const path = ensureManagedParent(root, relativePath, { allowLeafSymlink: true });
  try {
    symlinkSync("AGENTS.md", path);
    return true;
  } catch (error) {
    if (SYMLINK_UNSUPPORTED.has(error?.code)) return false;
    throw new Error(`cannot probe symlink support in ${root}: ${describe(error)}`, { cause: error });
  } finally {
    rmSync(path, { force: true });
  }
}

export function restoreManagedEntry(record) {
  const path = assertManagedPathSafe(record.targetRoot, record.relativePath, { allowLeafSymlink: true });
  if (record.kind === "missing") {
    rmSync(path, { recursive: true, force: true });
  } else if (record.kind === "file") {
    const current = lstat(path);
    if (current?.isDirectory() && !current.isSymbolicLink()) rmSync(path, { recursive: true, force: true });
    const content = readFileSync(record.backup);
    writeManagedBufferAtomic(record.targetRoot, record.relativePath, content, record.mode);
  } else if (record.kind === "symlink") {
    const current = lstat(path);
    if (current?.isDirectory() && !current.isSymbolicLink()) rmSync(path, { recursive: true, force: true });
    writeManagedSymlinkAtomic(record.targetRoot, record.relativePath, record.linkTarget);
  } else if (record.kind === "directory") {
    const current = lstat(path);
    if (current && (current.isSymbolicLink() || !current.isDirectory())) rmSync(path, { force: true });
    mkdirSync(path, { recursive: true });
  }
}

function writeManagedBufferAtomic(root, relativePath, content, mode) {
  const path = ensureManagedParent(root, relativePath, { allowLeafSymlink: true });
  const temporaryRelative = `${relativePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  const temporaryPath = ensureManagedParent(root, temporaryRelative);
  try {
    writeFileSync(temporaryPath, content, { flag: "wx" });
    // Reapply the captured permission bits before the rename so the restored file keeps its exec bit
    // (writeFileSync would otherwise leave it at the umask default).
    if (mode !== undefined) chmodSync(temporaryPath, mode);
    assertManagedPathSafe(root, relativePath, { allowLeafSymlink: true });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}
