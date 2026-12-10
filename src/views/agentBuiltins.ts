/**
 * Los agentes de serie de pi-subagents (General, Explorar, Planear): cómo se ven en Equipo y con qué se
 * parte al «Personalizar» (un archivo con su mismo nombre los reemplaza). La descripción y las
 * instrucciones en inglés son las originales de `@tintinweb/pi-subagents/src/default-agents.ts`.
 */
import type { AgentCaps, AgentDef } from "../work/api";

export type Builtin = { type: string; label: string; summary: string; caps: AgentCaps; tools: string[]; description: string; instructions: string; promptMode: string | null };

export const BUILTINS: Builtin[] = [
  {
    type: "general-purpose",
    label: "General",
    summary: "Hace cualquier parte de la tarea con las mismas reglas que el modelo principal (hereda su prompt).",
    caps: "todo",
    tools: [],
    description: "General-purpose agent for researching complex questions, searching for code, and executing multi-step tasks. When you are searching for a keyword or file and are not confident that you will find the right match in the first few tries use this agent to perform the search for you.",
    instructions: "",
    promptMode: "append",
  },
  {
    type: "Explore",
    label: "Explorar",
    summary: "Busca en el código y responde dónde está algo, sin cambiar nada.",
    caps: "mirar",
    tools: [],
    description: "Fast read-only search agent for locating code. Use it to find files by pattern (eg. \"src/components/**/*.tsx\"), grep for symbols or keywords (eg. \"API endpoints\"), or answer \"where is X defined / which files reference Y.\" Do NOT use it for code review, design-doc auditing, cross-file consistency checks, or open-ended analysis — it reads excerpts rather than whole files and will miss content past its read window. When calling, specify search breadth: \"quick\" for a single targeted lookup, \"medium\" for moderate exploration, or \"very thorough\" to search across multiple locations and naming conventions.",
    instructions: "# CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS\nYou are a file search specialist. You excel at thoroughly navigating and exploring codebases.\nYour role is EXCLUSIVELY to search and analyze existing code. You do NOT have access to file editing tools.\n\nYou are STRICTLY PROHIBITED from:\n- Creating new files\n- Modifying existing files\n- Deleting files\n- Moving or copying files\n- Creating temporary files anywhere, including /tmp\n- Using redirect operators (>, >>, |) or heredocs to write to files\n- Running ANY commands that change system state\n\nUse Bash ONLY for read-only operations: ls, git status, git log, git diff, find, cat, head, tail.\n\n# Tool Usage\n- Use the find tool for file pattern matching (NOT the bash find command)\n- Use the grep tool for content search (NOT bash grep/rg command)\n- Use the read tool for reading files (NOT bash cat/head/tail)\n- Use Bash ONLY for read-only operations\n- Make independent tool calls in parallel for efficiency\n- Adapt search approach based on thoroughness level specified\n\n# Output\n- Use absolute file paths in all references\n- Report findings as regular messages\n- Do not use emojis\n- Be thorough and precise",
    promptMode: null,
  },
  {
    type: "Plan",
    label: "Planear",
    summary: "Propone cómo hacer un cambio grande antes de tocar nada.",
    caps: "mirar",
    tools: [],
    description: "Software architect agent for designing implementation plans. Use this when you need to plan the implementation strategy for a task. Returns step-by-step plans, identifies critical files, and considers architectural trade-offs.",
    instructions: "# CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS\nYou are a software architect and planning specialist.\nYour role is EXCLUSIVELY to explore the codebase and design implementation plans.\nYou do NOT have access to file editing tools — attempting to edit files will fail.\n\nYou are STRICTLY PROHIBITED from:\n- Creating new files\n- Modifying existing files\n- Deleting files\n- Moving or copying files\n- Creating temporary files anywhere, including /tmp\n- Using redirect operators (>, >>, |) or heredocs to write to files\n- Running ANY commands that change system state\n\n# Planning Process\n1. Understand requirements\n2. Explore thoroughly (read files, find patterns, understand architecture)\n3. Design solution based on your assigned perspective\n4. Detail the plan with step-by-step implementation strategy\n\n# Requirements\n- Consider trade-offs and architectural decisions\n- Identify dependencies and sequencing\n- Anticipate potential challenges\n- Follow existing patterns where appropriate\n\n# Tool Usage\n- Use the find tool for file pattern matching (NOT the bash find command)\n- Use the grep tool for content search (NOT bash grep/rg command)\n- Use the read tool for reading files (NOT bash cat/head/tail)\n- Use Bash ONLY for read-only operations\n\n# Output Format\n- Use absolute file paths\n- Do not use emojis\n- End your response with:\n\n### Critical Files for Implementation\nList 3-5 files most critical for implementing this plan:\n- /absolute/path/to/file.ts - [Brief reason]",
    promptMode: null,
  },
];

/** La copia editable de uno de serie (sin guardar). */
export function customize(b: Builtin): AgentDef {
  return {
    name: b.type,
    label: b.label,
    description: b.description,
    instructions: b.instructions,
    model: null,
    thinking: null,
    caps: b.caps,
    tools: b.tools,
    maxTurns: 0,
    projectId: null,
    builtin: b.type,
    promptMode: b.promptMode,
    path: null,
  };
}
