// subagent - built-in tool definition.
//
// NOTE: Execution of this tool is intercepted and orchestrated on the host by
// unpacked/js/modules/subagents_core.js (via chat_tool_boxes.js:executeTool).
// TOOL_META below controls the tool's schema, description, modes, and default
// permission; editing the fallback handler body will not affect host execution.
const TOOL_META = {
    "name": "subagent",
    "description": "Delegate a self-contained read-only repository exploration ('explore'), deep research ('research'), or independent critic review ('critic') task to an isolated subagent with its own context window. A critic call runs every model configured in Settings -> Subagents -> Critic review as an independent panel and returns one aggregated result in configuration order; with no configured models it uses one default subagent model. Critics run sequentially by default, with bounded parallel execution available in settings. Subagents cannot see the parent conversation, so provide a complete brief. A critic may delegate only synchronous 'explore' or 'research' children; critic nesting, asynchronous critic children, and third-level nesting are not allowed. Finished reports are saved as Markdown under .agent/subagent/runs/; the report returned to you includes the file path.",
    "parameters": {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["run", "status", "wait", "cancel"],
                "description": "Lifecycle action. Defaults to 'run'. Use 'status' to check running/finished subagents, 'wait' to block until background subagents complete, or 'cancel' to stop one."
            },
            "profile": {
                "type": "string",
                "enum": ["explore", "research", "critic"],
                "description": "Required when action='run' (or action is omitted); not required for 'status', 'wait', or 'cancel'. 'explore' inspects repository files/symbols/PDFs/images/changes; 'research' adds installed read-only web search and URL fetching tools; 'critic' runs an independent review on each configured critic model and returns all assessments in one ordered payload. Critic children must be synchronous 'explore' or 'research' calls only."
            },
            "task": {
                "type": "string",
                "description": "Required when action='run' (or action is omitted); not required for 'status', 'wait', or 'cancel'. Self-contained brief for the subagent (it has no access to the parent chat history). Include specific questions, file paths, or hypotheses. Cite files WORKSPACE-RELATIVE (\"src/app.js\") — the subagent's file tools are keyed that way, so a \"/workspace/...\" path copied from bash or py_run output is not what it wants."
            },
            "rationale": {
                "type": "string",
                "description": "One-sentence explanation of why this task is being delegated (displayed in UI and process logs)."
            },
            "scope": {
                "type": "string",
                "description": "Optional directory prefix or source boundary hint, workspace-relative with no leading slash (e.g. 'unpacked/js/modules/', not '/workspace/unpacked/js/modules/')."
            },
            "tools": {
                "type": "array",
                "items": {
                    "type": "string"
                },
                "description": "Optional extra read-only tools for THIS run only, on top of the profile's granted set (e.g. ['diff','fetch_url']). Use when the task needs a read-only tool the subagent lacks. Only installed, non-interactive, read-only tools are accepted; mutating tools, code execution, and nested subagents are always refused. This does not change the user's saved grants."
            },
            "async": {
                "type": "boolean",
                "description": "If true, launch in the background and return a subagent_id handle immediately. Requires async subagents enabled in Settings."
            },
            "subagent_id": {
                "type": "string",
                "description": "Target subagent ID for 'status' (optional; omit to list all) or 'cancel' (required)."
            },
            "subagent_ids": {
                "type": "array",
                "items": {
                    "type": "string"
                },
                "description": "Target subagent IDs for 'wait'. Omit to wait on all running async subagents in this session."
            },
            "wait_for": {
                "type": "string",
                "enum": ["all", "any"],
                "description": "For action='wait': wait until 'all' (default) or 'any' targeted subagent completes."
            },
            "timeout_sec": {
                "type": "number",
                "description": "Optional wait timeout in seconds (default 180, max 600)."
            }
        },
        "required": ["profile", "task"]
    },
    "modes": [
        "plan",
        "ask",
        "code"
    ],
    "permission": "always",
    "toolBox": 1
};

async function handler(args, api) {
    throw new Error("subagent is handled by the host (subagents_core.js), not by this worker stub.");
}