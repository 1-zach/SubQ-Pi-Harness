// ---------------------------------------------------------------------------
// Agent definition lookup (for model pins) and the advisor's configured model.
// Locations follow @tintinweb/pi-subagents, highest priority first:
//   <cwd>/.pi/agents, <cwd>/.agents/agents, <agentDir>/agents, package agents.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as path from "node:path";

export function agentDirs(cwd: string, agentDir: string, packageAgentsDir: string): string[] {
  return [path.join(cwd, ".pi", "agents"), path.join(cwd, ".agents", "agents"), path.join(agentDir, "agents"), packageAgentsDir];
}

/** A YAML scalar: quoted (keeps #), or unquoted (a " #" starts a comment). */
function scalar(raw: string): string {
  const text = raw.trim();
  const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(text);
  if (quoted) return quoted[2] ?? "";
  return text.replace(/\s+#.*$/, "").trim();
}

function frontmatter(text: string): Record<string, string> {
  // A BOM is invisible but would stop the file from matching at all.
  const body = text.replace(/^\uFEFF/, "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*?)\s*$/.exec(line);
    if (kv) out[(kv[1] ?? "").toLowerCase()] = scalar(kv[2] ?? "");
  }
  return out;
}

export interface AgentModelPin {
  name: string;
  file: string;
  /** "provider/modelId", "subq-router/auto", or undefined when the agent inherits. */
  model?: string;
}

/** Find an agent's model pin by agent name (case-insensitive), first match by priority. */
export function findAgentModel(name: string, dirs: string[]): AgentModelPin | undefined {
  const wanted = name.trim().toLowerCase();
  for (const dir of dirs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      let text = "";
      try {
        text = fs.readFileSync(path.join(dir, file), "utf8").slice(0, 4_000);
      } catch {
        continue;
      }
      const fm = frontmatter(text);
      const agentName = (fm.name ?? file.replace(/\.md$/, "")).toLowerCase();
      if (agentName !== wanted) continue;
      const model = fm.model && fm.model !== "inherit" ? fm.model : undefined;
      return { name: agentName, file: path.join(dir, file), model };
    }
  }
  return undefined;
}

export interface AgentPermission {
  /** Glob paths (relative to cwd) the agent may write; empty means no restriction. */
  scope?: string[];
  name: string;
  file: string;
  /**
   * `permissions:` in the definition, when the harness enforces it:
   * `read-only` (no writes at all) or `workspace-only` (writes only inside
   * `_workspace/`). Anything else is undefined.
   */
  permission?: "read-only" | "workspace-only";
  /** Tools that must be confirmed before use (`ask: bash, write`). */
  ask: string[];
}

/**
 * Declared permissions of an agent definition by name (first match by
 * priority, same lookup order as findAgentModel). Unknown keys are ignored by
 * Pi, so `permissions:` is a harness-only convention.
 */
export function findAgentPermission(name: string, dirs: string[]): AgentPermission | undefined {
  const wanted = name.trim().toLowerCase();
  for (const dir of dirs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      let text = "";
      try {
        text = fs.readFileSync(path.join(dir, file), "utf8").slice(0, 4_000);
      } catch {
        continue;
      }
      const fm = frontmatter(text);
      const agentName = (fm.name ?? file.replace(/\.md$/, "")).toLowerCase();
      if (agentName !== wanted) continue;
      const declared = String(fm.permissions ?? "").trim().toLowerCase();
      const permission = declared === "read-only" || declared === "workspace-only" ? declared : undefined;
      const ask = String(fm.ask ?? "").split(",").map((t) => t.trim()).filter(Boolean);
      const scope = String(fm.scope ?? "").split(",").map((g) => g.trim()).filter(Boolean);
      return { name: agentName, file: path.join(dir, file), permission, ask, scope };
    }
  }
  return undefined;
}

/** All agent model pins in the given directories (for startup warnings). */
export function listAgentPins(dirs: string[]): AgentModelPin[] {
  const seen = new Set<string>();
  const out: AgentModelPin[] = [];
  for (const dir of dirs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const fm = frontmatter(fs.readFileSync(path.join(dir, file), "utf8").slice(0, 4_000));
        const name = (fm.name ?? file.replace(/\.md$/, "")).toLowerCase();
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ name, file: path.join(dir, file), model: fm.model && fm.model !== "inherit" ? fm.model : undefined });
      } catch {
        // unreadable file: skip
      }
    }
  }
  return out;
}

/** advisor-pi's saved model ({provider, modelId}) or undefined. */
export function advisorModel(agentDir: string): { provider: string; modelId: string } | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(agentDir, "advisor-pi-preferences", "model.json"), "utf8"));
    if (typeof raw?.provider === "string" && typeof raw?.modelId === "string") return { provider: raw.provider, modelId: raw.modelId };
  } catch {
    // not configured
  }
  return undefined;
}

export function splitModelRef(ref: string): { provider: string; modelId: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), modelId: ref.slice(i + 1) };
}
