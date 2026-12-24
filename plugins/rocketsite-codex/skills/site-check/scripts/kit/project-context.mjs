import { existsSync, readFileSync } from "node:fs";
import { assertManagedPathSafe, safeRelativePath } from "./managed-fs.mjs";

export const DEFAULT_PROJECT_CONTEXT_PATH = ".agentkit/context.json";

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

export function projectContextRelativePath(project, label) {
  const declared = project?.context ?? DEFAULT_PROJECT_CONTEXT_PATH;
  if (typeof declared !== "string" || declared.length === 0) {
    throw new Error(`${label}: context must be a non-empty project-relative path`);
  }
  return safeRelativePath(declared, declared);
}

/**
 * Resolves the one context manifest declared by `.agentkit/project.json`.
 *
 * Every delivered runtime uses this function. A missing project may use the conventional path for
 * pre-init tooling, but a present malformed project or unsafe declared path always fails loudly;
 * neither condition is allowed to masquerade as a healthy default configuration.
 */
export function resolveProjectContextPath(projectRoot, {
  project = null,
  mustExist = true,
  requireProject = false,
} = {}) {
  const projectPath = assertManagedPathSafe(projectRoot, ".agentkit/project.json");
  let loadedProject = project;
  if (loadedProject === null) {
    if (!existsSync(projectPath)) {
      if (requireProject) throw new Error(`${projectPath} is missing`);
    } else {
      try {
        loadedProject = JSON.parse(readFileSync(projectPath, "utf8"));
      } catch (error) {
        throw new Error(`${projectPath} is unreadable: ${describe(error)}`, { cause: error });
      }
    }
  }

  const relativePath = projectContextRelativePath(loadedProject, projectPath);
  const path = assertManagedPathSafe(projectRoot, relativePath);
  if (mustExist && !existsSync(path)) {
    throw new Error(`${relativePath} is missing; restore it or update .agentkit/project.json -> context`);
  }
  return { path, relativePath, project: loadedProject };
}
